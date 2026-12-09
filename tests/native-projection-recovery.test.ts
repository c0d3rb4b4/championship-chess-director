import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,copyFileSync,writeFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {DEFAULT_POSITION} from "chess.js";
import {Store} from "../src/server/store.js";
import {exportCentralRaw,retireCentralRaw} from "../src/analysis/director/raw-archive.js";
import {exportProjectionEvidence, importProjectionEvidence} from "../src/analysis/director/evidence-repair.js";
import {ShadowArchive} from "../src/analysis/director/archive.js";
import {ProjectionRecovery,recoveryPageSize} from "../src/analysis/director/projection-recovery.js";
import {validatedTarget} from "../src/analysis/director/shadow.js";
import {digest} from "../src/analysis/contracts.js";
import {alternativesId,type ShadowProjection,type LocalAlternativesProjection} from "../src/analysis/director/projection.js";
import {scalarTargets,sceneProjectionId} from "../src/analysis/director/scene-projection.js";

const sources=[{worker:"w",journal:"j",profile:"p"},{worker:"w",journal:"j",profile:"multi"}];
const recovered=(archive:ShadowArchive,now:number)=>archive.dueRecoveredProjections(now,sources);

function fixture(t:import("node:test").TestContext) {
  const dir=mkdtempSync(join(tmpdir(),"projection-restore-")),path=join(dir,"broadcast"),ap=join(dir,"archive");
  let store=new Store(path),archive=new ShadowArchive(ap,"deployment",10,{workerId:"w",journalId:"j",analysisProfileId:"p"});
  t.after(()=>{archive.close();store.close();rmSync(dir,{recursive:true,force:true});});
  store.selectGame("take",0,"real","game");store.sessionDelay(1,100);
  const owner=store.beginLocalTransfer(0,"native","w","j");store.bindLocalBoot(owner.revision,"boot");store.finishLocalTransfer(owner.revision,"native");
  const root=store.feedEvent(1,"game","authority",null,0,100,null,{interrupted:false,
    position:{startFen:DEFAULT_POSITION,moves:[],actual:{fen:DEFAULT_POSITION},revision:1,summary:{result:null}}} as any);
  const raw={identity:"game",epoch:1,revision:1,root,eligible:100,delayMs:100,startFen:DEFAULT_POSITION,moves:[],fen:DEFAULT_POSITION};
  const validated=validatedTarget(raw);assert.ok(typeof validated!=="string");
  const target=validated;
  archive.bind(target.binding,digest([raw.startFen,raw.moves,raw.fen]));
  let seq=0;
  const write=(event:any,receipt=10)=>archive.ingest("w","j",[{entry:{workerId:"w",journalId:"j",eventSeq:String(++seq),event},receipt}]);
  write({kind:"assign",revision:"1",fence:"1",desired:{...target.binding,position:target.position,role:"deep",state:"running",analysisProfileId:"p"}});
  function stage(depth=20,receipt=10) {
    write({kind:"line",raw:"info depth 20 score cp 17 pv e2e4",fence:"1",assignmentRevision:"1",segment:{binding:digest([target.binding.gameIdentity,1,1]),jobId:"deep",
      multiPv:1,analysisProfileId:"p",positionKey:target.binding.positionKey,engineGeneration:"g",searchId:"search"},
      info:{depth,whiteScore:{unit:"cp",value:17,bound:"exact"},pv:["e2e4"]}},receipt);
    return archive.dueProjections(100000)[0];
  }
  function snapshot(which:"broadcast"|"archive") {
    if (which==="broadcast") {store.close();copyFileSync(path,path+".backup");store=new Store(path);}
    else {archive.close();copyFileSync(ap,ap+".backup");archive=new ShadowArchive(ap,"deployment",10,{workerId:"w",journalId:"j",analysisProfileId:"p"});}
  }
  function retireRaw() {
    archive.close();
    try {
      const now=40*86_400_000,page=exportCentralRaw(ap,"deployment",dir,30,undefined,now);
      assert.ok(page.exported);
      retireCentralRaw(ap,"deployment",page.archivePath,30,now);
    } finally {archive=new ShadowArchive(ap,"deployment",10,{workerId:"w",journalId:"j",analysisProfileId:"p"});}
  }
  function restore(which:"broadcast"|"archive") {
    if(which==="broadcast"){store.close();copyFileSync(path+".backup",path);store=new Store(path);}
    else {archive.close();copyFileSync(ap+".backup",ap);archive=new ShadowArchive(ap,"deployment",10,{workerId:"w",journalId:"j",analysisProfileId:"p"});}
  }
  function recover() {
    const recovery=new ProjectionRecovery(archive);
    let pages=0;
    while(!recovery.ready){const q=recovery.request()!;assert.ok(q);assert.ok(q.rows.length<=32);
      assert.equal(recovery.request(),undefined);recovery.accept(store.reconcileProjections(q));assert.ok(++pages<30);}
    return pages;
  }
  const inspect=(sql:string)=>{const db=new DatabaseSync(path);try{return db.prepare(sql).get();}finally{db.close();}};
  return {get store(){return store;},get archive(){return archive;},path,ap,raw,stage,snapshot,restore,retireRaw,recover,inspect,
    offline<T>(action:()=>T) {
      archive.close();store.close();
      try { return action(); }
      finally { store=new Store(path);archive=new ShadowArchive(ap,"deployment",10,{workerId:"w",journalId:"j",analysisProfileId:"p"}); }
    }};
}

test("broadcast restore replays settled evidence once with original delay, HOLD and correction gates",t=>{
  const f=fixture(t);f.snapshot("broadcast");
  const item=f.stage();assert.ok(item);
  assert.equal(f.store.receiveRootProjection(item,110,true),"accepted");f.archive.settleProjection(item.id,"accepted");
  f.retireRaw();
  // The original delivery remains recoverable after its settled bucket is retired.
  const db=new DatabaseSync(f.ap);db.prepare("DELETE FROM analysis_projection_outbox WHERE id=?").run(item.id);db.close();
  f.restore("broadcast");assert.equal(f.recover(),2);
  assert.deepEqual(f.archive.dueRecoveredProjections(110,[]),[]);
  assert.deepEqual(f.archive.dueRecoveredProjections(110,[{...sources[0],profile:"retired"}]),[]);
  assert.deepEqual(recovered(f.archive,109),[]);
  const [replayed]=recovered(f.archive,110);assert.deepEqual(replayed,item);
  assert.equal(f.store.receiveRootProjection(replayed,110,false),undefined);
  assert.equal(f.store.receiveRootProjection(replayed,110,true),"accepted");
  assert.equal(f.store.receiveRootProjection(replayed,120,true),"accepted");
  f.archive.settleProjection(item.id,"accepted");f.recover();
  assert.equal(f.inspect("SELECT count(*) n FROM feed_events WHERE source='native-deep-shadow'")?.n,1);
  assert.equal(f.inspect("SELECT received_ms r,eligible_ms e FROM feed_events WHERE source='native-deep-shadow'")?.r,10);
  f.restore("broadcast");
  f.store.feedEvent(1,"game","authority",null,20,120,null,{interrupted:true,position:null});
  f.recover();assert.equal(f.store.receiveRootProjection(recovered(f.archive,120)[0],120,true),"superseded");
});

test("analysis restore behind receipt settles pending evidence; missing evidence records an explicit gap",t=>{
  const f=fixture(t),item=f.stage();f.retireRaw();f.snapshot("archive");
  assert.equal(f.store.receiveRootProjection(item,110,true),"accepted");f.archive.settleProjection(item.id,"accepted");
  f.restore("archive");f.recover();assert.deepEqual(recovered(f.archive,110),[]);
  assert.deepEqual(f.archive.dueProjections(110),[]);
  const db=new DatabaseSync(f.ap);db.exec("DELETE FROM projection_delivery_evidence; DELETE FROM analysis_projection_outbox");db.close();
  assert.throws(()=>f.recover(),/PROJECTION_EVIDENCE_MISSING/);
  const gaps=new DatabaseSync(f.ap,{readOnly:true});
  try {assert.equal(gaps.prepare("SELECT reason FROM gaps WHERE journal='broadcast'").get()?.reason,"PROJECTION_EVIDENCE_MISSING");}
  finally{gaps.close();}
});

test("receipt corruption and missing accepted feed rows fail closed; stale recovery replies are rejected",t=>{
  const f=fixture(t),item=f.stage();assert.equal(f.store.receiveRootProjection(item,110,true),"accepted");
  f.archive.settleProjection(item.id,"accepted");
  const recovery=new ProjectionRecovery(f.archive),q=recovery.request()!;
  assert.throws(()=>recovery.accept({token:"old-worker",rows:[]}),/STALE_PROJECTION_RECOVERY/);
  assert.throws(()=>recovery.accept({token:q.token,rows:[]}),/INVALID_PROJECTION_RECOVERY/);
  recovery.accept(f.store.reconcileProjections(q));
  const db=new DatabaseSync(f.path);
  try {
    db.exec("UPDATE deep_projection_receipts SET fingerprint='changed'");
    assert.throws(()=>f.recover(),/PROJECTION_EVIDENCE_CONFLICT/);
    db.prepare("UPDATE deep_projection_receipts SET fingerprint=?").run(digest([item]));
    db.exec("DELETE FROM feed_events WHERE source='native-deep-shadow'");
    assert.throws(()=>f.recover(),/PROJECTION_EVENT_MISSING/);
  } finally{db.close();}
});

test("rejected evidence remains rejected after broadcast restore and bounded sweeps cover multiple pages",t=>{
  const f=fixture(t);f.snapshot("broadcast");
  const items=[];
  for(let i=0;i<recoveryPageSize+3;i++){
    const item=f.stage(20+i,10+i*500);items.push(item);
    // Future selection rejects the evidence; restoration must preserve that rejection.
    f.archive.settleProjection(item.id,"superseded");
  }
  f.restore("broadcast");assert.equal(f.recover(),4);
  assert.deepEqual(recovered(f.archive,100000),[]);
  assert.equal(f.inspect("SELECT count(*) n FROM deep_projection_receipts")?.n,items.length);
  assert.equal(f.inspect("SELECT count(*) n FROM feed_events WHERE source='native-deep-shadow'")?.n,0);
});

test("restored local alternatives and child frames preserve envelopes and recheck native ownership",t=>{
  const f=fixture(t),deep=f.stage(),base={...deep,boot:"boot",fence:"1",revision:"3",originRevision:"1",
    originDemands:["demand"],dispatch:"dispatch",job:"job",demand:"demand"};
  const alt:LocalAlternativesProjection={...base,kind:"local-live-alternatives",id:"",profile:"multi",
    set:{iterationCompletion:"unknown",rows:[deep.row,{...deep.row,rank:2,pv:["d2d4"]}]}};
  alt.id=alternativesId(alt);
  const [target]=scalarTargets({live:f.raw,scene:{root:f.raw,scene:"line",candidates:["e4"],frames:[],index:0}});
  const scene={...base,kind:"local-scene-score" as const,id:"",seq:"3",binding:target.binding,witness:target.witness,
    demand:target.d.id,purpose:"candidate",scene:target.d.sceneId!,scope:target.scope,archive:false,move:target.move};
  scene.id=sceneProjectionId(scene);
  // Seed already-dispatched local envelopes, as written by the real stage/due path.
  // Their full derivation/membership is covered by native-local-results.test.ts.
  const db=new DatabaseSync(f.ap);
  for(const item of [alt,scene]) db.prepare("INSERT INTO projection_delivery_evidence VALUES(?,?,?,NULL)")
    .run(item.id,digest([item]),JSON.stringify(item));
  db.close();f.snapshot("broadcast");
  for(const item of [deep,alt,scene]){
    assert.equal(f.store.receiveRootProjection(item,110,true,true),"accepted");f.archive.settleProjection(item.id,"accepted");
  }
  const backupBroadcast=f.path+".paired";
  f.offline(()=>copyFileSync(f.path,backupBroadcast));
  f.snapshot("archive");
  f.offline(()=>{
    const bundle=exportProjectionEvidence(f.ap+".backup","deployment",backupBroadcast,[alt.id,scene.id]);
    const file=f.ap+".local-evidence";
    writeFileSync(file,JSON.stringify(bundle));
    const archive=new DatabaseSync(f.ap);
    try { archive.prepare("DELETE FROM projection_delivery_evidence WHERE id IN (?,?)").run(alt.id,scene.id); }
    finally { archive.close(); }
    assert.equal(importProjectionEvidence(f.ap,"deployment",f.path,file,bundle.sha256,"LOCAL-1").imported,2);
  });
  f.restore("broadcast");f.recover();
  const deliveries=recovered(f.archive,110);assert.equal(deliveries.length,3);
  for(const item of deliveries){assert.equal(f.store.receiveRootProjection(item,110,true,true),"accepted");f.archive.settleProjection(item.id,"accepted");}
  f.recover();assert.equal(f.inspect("SELECT count(*) n FROM deep_projection_receipts")?.n,3);
  f.restore("broadcast");f.recover();
  assert.equal(f.store.receiveRootProjection(scene,110,true,false),"superseded");
  f.archive.settleProjection(scene.id,"superseded");
  f.restore("broadcast");
  const transfer=f.store.beginLocalTransfer(2,"none","w","j");f.store.finishLocalTransfer(transfer.revision,"none");
  f.recover();
  for(const item of recovered(f.archive,110).filter((i:ShadowProjection)=>"kind" in i))
    assert.equal(f.store.receiveRootProjection(item,110,true,true),"superseded");
});

test("director thread bridge routes recovery before delivery and keeps recovery failures visible",async t=>{
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const f=fixture(t),item=f.stage(),dir=mkdtempSync(join(tmpdir(),"recovery-bridge-"));
  const file=join(dir,"thread.mjs");
  writeFileSync(file,`import {parentPort as p} from 'node:worker_threads';
    p.on('message',m=>{
      if(m.op==='recovered'){p.postMessage({recoveryReady:true});p.postMessage({projections:[${JSON.stringify(item)}]});}
      else if(m.op==='settle'||m.op==='recovery-failed')p.postMessage({state:'recording'});
      else if(m.op==='close')p.close();
    });
    p.postMessage({recovery:{token:'startup',phase:'archive',after:'',rows:[]}});`);
  const shadow=new ShadowAnalysis("unused",pathToFileURL(file));
  t.after(async()=>{await shadow.close();rmSync(dir,{recursive:true,force:true});});
  const calls:string[]=[];
  shadow.reconcileProjections=q=>{calls.push("reconcile");return f.store.reconcileProjections(q);};
  shadow.receiveProjection=p=>{calls.push("deliver");return f.store.receiveRootProjection(p,110,true);};
  const until=async(check:()=>boolean)=>{for(let i=0;i<200;i++){if(check())return;await sleep(10);}assert.fail(JSON.stringify(shadow.status));};
  shadow.enable(true);await until(()=>shadow.status.state==="recording");
  assert.deepEqual(calls,["reconcile","deliver"]);
  assert.equal(shadow.projectionReady,true);await shadow.close();
  assert.equal(shadow.projectionReady,false);
  shadow.reconcileProjections=()=>{throw Error("PROJECTION_EVENT_MISSING");};
  shadow.enable(true);await until(()=>shadow.status.reason==="PROJECTION_EVENT_MISSING");
  await sleep(50); // Script deliberately sends a healthy recording update after the failure.
  assert.equal(shadow.status.state,"blocked");assert.equal(shadow.status.reason,"PROJECTION_EVENT_MISSING");
  assert.deepEqual(calls,["reconcile","deliver"]);
});

test("paired evidence CLI repairs a missing ledger without resetting cursor, receipt, delay or release gates",t=>{
  const f=fixture(t);
  const item=f.stage();
  f.snapshot("broadcast");
  const olderBroadcast=f.path+".earlier";
  copyFileSync(f.path+".backup",olderBroadcast);
  assert.equal(f.store.receiveRootProjection(item,110,true),"accepted");
  // The backup is from the lost-reply window. Its accepted broadcaster receipt
  // is authoritative even though the sender's envelope has not settled yet.
  f.snapshot("archive");f.snapshot("broadcast");
  const entry=process.env.ANALYSIS_TEST_ARCHIVE_CLI;
  const bundlePath=f.ap+".evidence.json";
  const cursor=f.archive.cursor("w","j");
  f.offline(()=>{
    const result=entry ? JSON.parse(execFileSync(process.execPath,[entry,"export-evidence",f.ap+".backup",
      "deployment",f.path+".backup",item.id],{encoding:"utf8"})) :
      exportProjectionEvidence(f.ap+".backup","deployment",f.path+".backup",[item.id]);
    assert.equal(result.page.entries[0].disposition,"accepted");
    assert.deepEqual(JSON.parse(result.page.entries[0].payload),item);
    writeFileSync(bundlePath,JSON.stringify(result));
    const db=new DatabaseSync(f.ap);
    try { db.exec("DELETE FROM projection_delivery_evidence; DELETE FROM analysis_projection_outbox"); }
    finally { db.close(); }
  });
  assert.throws(()=>f.recover(),/PROJECTION_EVIDENCE_MISSING/);
  f.offline(()=>{
    const {sha256}=exportProjectionEvidence(f.ap+".backup","deployment",f.path+".backup",[item.id]);
    const run=()=>entry ? JSON.parse(execFileSync(process.execPath,[entry,"import-evidence",f.ap,
      "deployment",f.path,bundlePath,sha256,"INC-123"],{encoding:"utf8"})) :
      importProjectionEvidence(f.ap,"deployment",f.path,bundlePath,sha256,"INC-123");
    assert.equal(run().imported,1);
    assert.equal(run().imported,0);
    const db=new DatabaseSync(f.ap,{readOnly:true});
    try {
      assert.equal(db.prepare("SELECT incident FROM projection_evidence_repairs WHERE digest=?").get(sha256)?.incident,"INC-123");
      assert.equal(db.prepare("SELECT count(*) n FROM gaps WHERE reason='PROJECTION_EVIDENCE_MISSING'").get()?.n,1);
    } finally { db.close(); }
  });
  assert.equal(f.archive.cursor("w","j"),cursor);
  f.recover();
  assert.deepEqual(recovered(f.archive,110),[]);
  assert.equal(f.inspect("SELECT count(*) n FROM deep_projection_receipts")?.n,1);
  copyFileSync(olderBroadcast,f.path+".backup");
  f.restore("broadcast");
  f.recover();
  assert.deepEqual(recovered(f.archive,109),[]);
  assert.deepEqual(recovered(f.archive,110),[item]);
  assert.equal(f.store.receiveRootProjection(item,110,false),undefined);
  f.store.feedEvent(1,"game","authority",null,20,120,null,{interrupted:true,position:null});
  assert.equal(f.store.receiveRootProjection(item,120,true),"superseded");
});

test("evidence repair rejects tampering, partial or conflicting receipts and rolls back a failed page",t=>{
  const f=fixture(t), earlier=f.stage();
  assert.equal(f.store.receiveRootProjection(earlier,110,true),"accepted");
  f.archive.settleProjection(earlier.id,"accepted");
  const later=f.stage(22,510);
  const items=[earlier,later].sort((a,b)=>a.id<b.id?-1:1);
  f.store.feedEvent(1,"game","authority",null,20,120,null,{interrupted:true,position:null});
  assert.equal(f.store.receiveRootProjection(later,610,true),"superseded");
  f.archive.settleProjection(later.id,"superseded");
  f.snapshot("archive");f.snapshot("broadcast");
  const bundle=exportProjectionEvidence(f.ap+".backup","deployment",f.path+".backup",items.map(item=>item.id));
  const file=f.ap+".evidence.json";
  const run=()=>importProjectionEvidence(f.ap,"deployment",f.path,file,bundle.sha256,"INC-124");
  const tampered=structuredClone(bundle);
  tampered.page.entries[0].payload=tampered.page.entries[0].payload.replace("firstReceipt","changedReceipt");
  writeFileSync(file,JSON.stringify(tampered));
  assert.throws(run,/Invalid evidence page or digest/);
  writeFileSync(file,JSON.stringify(bundle));
  assert.throws(run,/locked/);

  f.offline(()=>{
    const archive=new DatabaseSync(f.ap), broadcast=new DatabaseSync(f.path);
    try {
      archive.exec("DELETE FROM projection_delivery_evidence; DELETE FROM analysis_projection_outbox");
      const noEvidence=()=>assert.equal(archive.prepare("SELECT count(*) n FROM projection_delivery_evidence").get()?.n,0);
      const receipt=broadcast.prepare("SELECT * FROM deep_projection_receipts WHERE id=?").get(items[1].id)!;
      broadcast.prepare("DELETE FROM deep_projection_receipts WHERE id=?").run(items[1].id);
      assert.throws(run,/PROJECTION_RECEIPT_MISSING/);noEvidence();
      broadcast.prepare("INSERT INTO deep_projection_receipts VALUES(?,?,?)").run(receipt.id,receipt.fingerprint,receipt.event_id);
      broadcast.exec("UPDATE feed_events SET eligible_ms=eligible_ms+1 WHERE source='native-deep-shadow'");
      assert.throws(run,/PROJECTION_EVENT_MISMATCH/);noEvidence();
      broadcast.exec("UPDATE feed_events SET eligible_ms=eligible_ms-1 WHERE source='native-deep-shadow'");
      archive.exec(`CREATE TRIGGER interrupted_import BEFORE INSERT ON projection_delivery_evidence
        WHEN new.id='${items[1].id}' BEGIN SELECT RAISE(ABORT,'injected import interruption'); END;`);
      assert.throws(run,/injected import interruption/);noEvidence();
      assert.equal(archive.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='projection_evidence_repairs'").get()?.n,0);
      archive.exec("DROP TRIGGER interrupted_import");
      assert.equal(run().imported,2);
      assert.equal(archive.prepare("SELECT disposition FROM projection_delivery_evidence WHERE id=?").get(later.id)?.disposition,"superseded");
      assert.throws(()=>importProjectionEvidence(f.ap,"deployment",f.path,file,bundle.sha256,"OTHER"),/INCIDENT_CONFLICT/);
    } finally { broadcast.close(); archive.close(); }
  });
  f.recover();
  assert.deepEqual(recovered(f.archive,610),[]);
});
