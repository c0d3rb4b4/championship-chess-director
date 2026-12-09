import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ShadowArchive } from "../src/analysis/director/archive.js";
import { reconcileRecording, type LocalConnection } from "../src/analysis/director/worker-client.js";
import { JournalDb } from "../src/analysis/journal-db.js";
import { repairWorkerGeneration } from "../src/analysis/journal-repair.js";

function fixture(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(),"journal-repair-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const source = join(dir,"backup.sqlite"), target = join(dir,"new.sqlite"), central = join(dir,"director.sqlite");
  const db = new JournalDb(source,"worker","old-boot");
  const previousJournalId = db.journalId;
  const guard = db.mutate({op:"acquire",identity:{journalId:previousJournalId,coordinatorId:"owner",incarnationId:"old"}},0).status.lease!;
  db.mutate({op:"ack",guard,through:"1"},1);
  db.close();
  const backupSha256 = createHash("sha256").update(readFileSync(source)).digest("hex");
  const request = {workerId:"worker",previousJournalId,backupSha256,incidentId:"backup-incident",expectedDirectorCursor:"3"};
  const archive = new ShadowArchive(central,"owner");
  archive.ingest("worker",previousJournalId,["1","2","3"].map(eventSeq=>({
    entry:{workerId:"worker",journalId:previousJournalId,eventSeq,event:{kind:"fixture"}},
    receipt:Number(eventSeq),
  })));
  archive.close();
  return {dir,source,target,central,request,guard};
}

test("repair preserves the stopped backup and creates one fresh, fenced, idempotent journal", t => {
  const f = fixture(t), before = readFileSync(f.source);
  assert.throws(()=>repairWorkerGeneration(f.source,f.target,{...f.request,backupSha256:"0".repeat(64)}),/digest mismatch/);
  assert.throws(()=>repairWorkerGeneration(f.source,f.target,{...f.request,previousJournalId:"wrong"}),/Wrong restored/);
  assert.throws(()=>repairWorkerGeneration(f.source,f.target,{...f.request,expectedDirectorCursor:"1"}),/Invalid generation/);
  assert.equal(existsSync(f.target),false);
  const busy = new JournalDb(f.source,"worker","still-live");
  try { assert.throws(()=>repairWorkerGeneration(f.source,f.target,f.request),/locked/); }
  finally { busy.close(); }
  // Reopening advances the boot fence, so prove that provenance is checked again.
  assert.throws(()=>repairWorkerGeneration(f.source,f.target,f.request),/digest mismatch/);
  writeFileSync(f.source,before);
  const repair = repairWorkerGeneration(f.source,f.target,f.request,10);
  assert.notEqual(repair.journalId,f.request.previousJournalId);
  assert.deepEqual(repairWorkerGeneration(f.source,f.target,f.request,11),repair);
  assert.throws(()=>repairWorkerGeneration(f.source,f.target,{...f.request,incidentId:"other"}),/different repair provenance/);
  assert.deepEqual(readFileSync(f.source),before);
  const db = new JournalDb(f.target,"worker","fresh-boot");
  try {
    assert.equal(db.repaired,true);
    assert.throws(()=>db.page(f.request.previousJournalId,"0"),/HISTORY_GAP/);
    assert.throws(()=>db.mutate({op:"ack",guard:f.guard,through:"1"},1),/HISTORY_GAP/);
    assert.equal(db.control.status().ack,"0");
    assert.equal(db.control.status().localParked,true);
    assert.deepEqual(db.page(repair.journalId,"0").entries.map(e=>[e.eventSeq,e.event.repair]),[["1",repair]]);
    assert.equal(db.write([{kind:"installation",utcMs:12}]).last,"2");
    const identity = {journalId:repair.journalId,coordinatorId:"owner",incarnationId:"next"};
    const guard = db.mutate({op:"acquire",identity},2).status.lease!;
    db.mutate({op:"arm",guard,expectedRevision:"0"},3);
    const command = {op:"demands" as const,guard,commandId:"budget",expectedRevision:"0",revision:"1"};
    const before = db.bounds();
    assert.throws(()=>db.mutate({...command,desired:{demands:[{budget:{kind:"budget"},jobId:"previous-batch"}]}},4),
      /FINITE_HISTORY_UNVERIFIED/);
    assert.deepEqual(db.bounds(),before);
    assert.equal(db.control.status().revision,"0");
    assert.equal(db.mutate({...command,desired:{demands:[],state:"idle"}},5).status.revision,"1");
  } finally { db.close(); }
});

test("adoption verifies provenance before accepting a new stream, and is atomic with its marker and gap", async t => {
  const f = fixture(t);
  const { workerId, previousJournalId } = f.request;
  const r = repairWorkerGeneration(f.source,f.target,f.request,10);
  const archive = new ShadowArchive(f.central,"owner");
  const raw = new DatabaseSync(f.central);
  const worker = new JournalDb(f.target,workerId,"fresh");
  try {
    assert.throws(()=>archive.reconcile(workerId,previousJournalId,{first:"1",last:"1"},"1"),/HISTORY_GAP/);
    assert.throws(()=>archive.reconcile(workerId,r.journalId,worker.bounds(),"0",true),/HISTORY_GAP/);
    assert.throws(()=>archive.authorizeGeneration({...r,expectedDirectorCursor:"4"}),/GENERATION_REPAIR_CONFLICT/);
    assert.equal(archive.authorizeGeneration(r).duplicate,false);
    assert.equal(archive.authorizeGeneration(r).duplicate,true);
    assert.throws(()=>archive.authorizeGeneration({...r,journalId:"other"}),/GENERATION_REPAIR_CONFLICT/);
    assert.throws(()=>archive.reconcile(workerId,previousJournalId,{first:"1",last:"3"},"1"),/HISTORY_GAP/);
    assert.throws(()=>archive.reconcile(workerId,r.journalId,worker.bounds(),"0"),/HISTORY_GAP/);

    const config = {workerId,journalId:r.journalId} as LocalConnection;
    const status = {recording:worker.bounds(),acknowledged:"0"};
    const page = worker.page(r.journalId,"0",1);
    let next = {...page, journalId:"wrong"};
    const client = {json:async (path:string)=>{
      assert.equal(path,"/v1/history?journalId="+r.journalId+"&after=0&limit=1");
      return next;
    }};
    const reconcile = () => reconcileRecording(client,archive,config,status,true,new AbortController().signal);
    await assert.rejects(reconcile(),/HISTORY_GAP/);
    next = {...page,entries:[{...page.entries[0],event:{...page.entries[0].event,utcMs:11}}]};
    await assert.rejects(reconcile(),/HISTORY_GAP/);
    next = page;
    raw.exec("CREATE TRIGGER interrupt_repair BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    await assert.rejects(reconcile(),/RECORDING_FAILED/);
    assert.equal(raw.prepare("SELECT adopted FROM journal_repairs").get()?.adopted,null);
    assert.equal(raw.prepare("SELECT 1 FROM gaps WHERE reason='journal-generation-repair'").get(),undefined);
    assert.equal(archive.cursor(workerId,r.journalId),"0");
    raw.exec("DROP TRIGGER interrupt_repair");
    await reconcile();
    assert.equal(archive.cursor(workerId,r.journalId),"1");
    assert.equal(archive.cursor(workerId,previousJournalId),"3");
    assert.equal(raw.prepare("SELECT count(*) n FROM observations WHERE journal=?").get(previousJournalId)?.n,3);
    assert.equal(raw.prepare("SELECT cursor FROM gaps WHERE reason='journal-generation-repair'").get()?.cursor,"3");
    assert.equal(archive.reconcile(workerId,r.journalId,worker.bounds(),"1",true),false);
  } finally { worker.close(); raw.close(); archive.close(); }
});

test("bundled worker repair and director authorization share the same provenance", t => {
  const f = fixture(t), worker = process.env.ANALYSIS_TEST_WORKER_CLI, director = process.env.ANALYSIS_TEST_ARCHIVE_CLI;
  if (!worker || !director) { t.skip("Requires both built analysis CLI paths"); return; }
  const request = join(f.dir,"request.json"), receipt = join(f.dir,"receipt.json");
  writeFileSync(request,JSON.stringify(f.request));
  const run = (script:string,...args:string[]) => execFileSync(process.execPath,[script,...args],{encoding:"utf8"});
  const args = ["archive","repair-generation",f.source,f.target,request];
  const output = run(worker,...args);
  assert.equal(run(worker,...args),output);
  writeFileSync(receipt,output);
  const adopted = run(director,"authorize-generation",f.central,"owner",receipt);
  assert.deepEqual(JSON.parse(adopted),{workerId:"worker",journalId:JSON.parse(output).journalId,duplicate:false});
});
