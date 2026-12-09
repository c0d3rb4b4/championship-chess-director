import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { JournalDb } from "../src/analysis/journal-db.js";
import type { Guard, Identity } from "../src/analysis/control.js";

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "stockfish-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "worker.sqlite");
}
test("lease TTL, grace, CAS and idempotency survive reconnect and stale principals cannot advance an ACK", t => {
  const path = scratch(t), db = new JournalDb(path, "compute", "boot1");
  const who: Identity = { coordinatorId: "prod", incarnationId: "boot-a", journalId: db.journalId };
  let closed = false;
  try {
    const guard: Guard = db.mutate({ op: "acquire", identity: who }, 100).status.lease!;
    assert.deepEqual(db.mutate({ op: "acquire", identity: who }, 101).status.lease, guard);
    const other = { ...who, incarnationId: "boot-b" };
    assert.throws(() => db.mutate({ op: "acquire", identity: other }, 15000), /LEASE_BUSY/);
    const command = { op: "assign" as const, guard, commandId: "x", revision: "1", expectedRevision: "0", desired: { state: "paused" } };
    assert.equal(db.mutate(command, 120).status.revision, "1");
    const end = db.bounds().last;
    assert.ok(db.mutate(command, 121).duplicate);
    assert.equal(db.bounds().last, end);
    assert.throws(() => db.mutate({ ...command, desired: {} }, 122), /COMMAND_CONFLICT/);
    assert.throws(() => db.mutate({ ...command, commandId: "y" }, 123), /REVISION_CONFLICT/);
    assert.equal(db.mutate({ op: "renew", guard }, 200).status.graceEndsAt, 135200);
    assert.throws(() => db.mutate({ op: "ack", guard, through: "100" }, 300), /INVALID_ACK/);
    db.mutate({ op: "ack", guard, through: end }, 300);
    assert.throws(() => db.mutate({ op: "ack", guard: { ...guard, journalId: "other" }, through: end }, 300), /HISTORY_GAP/);
    const takeover = db.mutate({ op: "acquire", identity: other }, 15200).status;
    assert.ok(BigInt(takeover.fence) > BigInt(guard.fence));
    assert.equal(takeover.confirmed, false); assert.equal(takeover.graceEndsAt, 135200);
    assert.throws(() => db.mutate({ op: "ack", guard, through: end }, 15201), /STALE_FENCE/);
    assert.throws(() => db.mutate(command, 15201), /STALE_FENCE/);
    db.close();
    closed = true;
    const next = new JournalDb(path, "compute", "boot2");
    try {
      assert.ok(BigInt(next.control.status().fence) > BigInt(takeover.fence));
      assert.equal(next.journalId, who.journalId);
      assert.equal(next.control.status().lease, undefined);
      assert.throws(() => next.mutate({ op: "renew", guard: takeover.lease! }, 1), /STALE_FENCE/);
      assert.equal(next.control.status().ack, end);
    } finally { next.close(); }
  } finally { if (!closed) db.close(); }
});

test("journal replay uses durable identities, continuation lock and explicit interrupted-search / missing-sequence evidence", t => {
  const path = scratch(t);
  const db = new JournalDb(path, "node", "boot1");
  let generation = "";
  try {
    assert.throws(() => new JournalDb(path, "node", "racing"), /locked/);
    generation = db.journalId;
    db.write([{ kind: "start", segment: { searchId: "A" }, utcMs: 1 }, { kind: "line", raw: "info nodes 9", utcMs: 2 }]);
    assert.equal(db.page(generation, "0", 1).entries[0].eventSeq, "1");
    assert.deepEqual(db.page(generation, "1", 10), db.page(generation, "1", 10));
    assert.throws(() => db.page("wrong", "0", 1), /HISTORY_GAP/);
    assert.throws(() => db.page(generation, "8", 1), /HISTORY_GAP/);
  } finally { db.close(); }
  assert.throws(() => new JournalDb(path, "another-node", "bad"), /belongs/);
  const next = new JournalDb(path, "node", "boot2");
  try {
    assert.equal(next.journalId, generation);
    assert.equal(next.page(generation, "2", 1).entries[0].event.reason, "unclean-search-end");
    next.write(Array.from({ length: 12 }, () => ({ kind: "line", utcMs: 4 })));
    assert.deepEqual(next.page(generation, "7", 5).entries.map(e => e.eventSeq), ["8", "9", "10", "11", "12"]);
    // Simulate a damaged/retired interval. Reader must never jump across the missing sequence.
    const other = new DatabaseSync(path);
    try { other.exec("DELETE FROM events WHERE seq=2"); } finally { other.close(); }
    assert.throws(() => next.page(generation, "1", 100), /HISTORY_GAP/);
  } finally { next.close(); }
});

test("a bounded journal reports pressure and a failed batch leaves its previous durable cursor intact", t => {
  const db = new JournalDb(scratch(t), "tiny", "boot1", 1);
  try {
    const raw = "x".repeat(60 * 1024);
    let pressure = false, committed = "0";
    assert.throws(() => {
      for (let i = 0; i < 40; i++) {
        committed = db.write([{ kind: "line", utcMs: i, raw }]).last;
        pressure ||= db.storage().highWater;
      }
    }, /full/i);
    assert.ok(pressure);
    assert.equal(db.bounds().last, committed);
    assert.equal(db.page(db.journalId, "0", 100).entries.length, Number(committed));
  } finally { db.close(); }
});

test("process death after commit and before ACK replays the same identities and records the interrupted interval", { timeout: 10000 }, async t => {
  const path = scratch(t);
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { JournalDb } from "./src/analysis/journal-db.ts";
    const db = new JournalDb(process.argv[1], "compute", "before");
    const bounds = db.write([{ kind: "start", segment: { searchId: "running" }, utcMs: 1 }]);
    process.send(bounds);
    setInterval(() => {}, 10000);
  `, path], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  const [bounds] = await once(child, "message");
  child.kill("SIGKILL");
  await exited;
  const recovered = new JournalDb(path, "compute", "after");
  try {
    assert.equal(recovered.control.status().ack, "0");
    const page = recovered.page(bounds.journalId, "0", 10);
    assert.equal(page.entries[0].eventSeq, bounds.last);
    assert.equal(page.entries[0].event.segment?.searchId, "running");
    assert.deepEqual(page.entries.slice(1).map(e => e.event.reason), ["unclean-worker-exit", "unclean-search-end"]);
    assert.deepEqual(recovered.page(bounds.journalId, "0", 10), page);
  } finally { recovered.close(); }
});

for (const point of ["reserved", "computing"] as const) {
  test("SIGKILL with a finite local batch " + point + " cannot reset its budget or silently lose its history", {timeout: 10000}, async t => {
    const path = scratch(t);
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { JournalDb } from "./src/analysis/journal-db.ts";
      const db = new JournalDb(process.argv[1], "broadcast", "first");
      const identity = {coordinatorId:"owner", incarnationId:"one", journalId:db.journalId};
      const guard = db.mutate({op:"acquire",identity},5).status.lease;
      db.mutate({op:"arm",guard,expectedRevision:"0"},5);
      db.mutate({op:"demands",guard,commandId:"set",expectedRevision:"0",revision:"1",desired:{state:"running",demands:[{jobId:"job"}]}},6);
      db.dispatch({dispatchId:"D",jobId:"job",multiPv:2,finite:true,fence:guard.fence,demandSetRevision:"1",demandIds:["batch"]},7);
      if (process.argv[2] === "computing") {
        const segment={engineGeneration:"G",searchId:"S",jobId:"job",analysisProfileId:"P",positionKey:"root",binding:"round",multiPv:2};
        db.write([{kind:"start",dispatchId:"D",segment,monotonicMs:10,utcMs:1},
          ...[14,18,20].map((time,i)=>({kind:"line",dispatchId:"D",segment,monotonicMs:time,utcMs:2,info:{nodes:i===1?"12":"11"}}))]);
      }
      process.send(db.bounds()); setInterval(()=>{},10000);
    `, path, point], {stdio:["ignore","ignore","inherit","ipc"]});
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const exited = once(child, "exit");
    const [bounds] = await once(child, "message");
    child.kill("SIGKILL"); await exited;
    const db = new JournalDb(path, "broadcast", "second");
    try {
      const job = db.local.load(["job"]).job;
      assert.equal(job.done, "incomplete");
      assert.equal(job.spentMs, point === "reserved" ? 0 : 10);
      assert.equal(job.nodes, point === "reserved" ? "0" : "12");
      assert.equal(db.control.status().confirmed, false);
      const gap = db.page(bounds.journalId, bounds.last, 10).entries.find(e => e.event.reason === "uncertain-local-dispatch");
      assert.equal(gap?.event.dispatchId, "D");
      const identity={coordinatorId:"owner", incarnationId:"two", journalId:db.journalId};
      const guard=db.mutate({op:"acquire",identity},1).status.lease!;
      assert.equal(db.control.status().localOrphanUnverified,true);
      assert.throws(()=>db.mutate({op:"demands",guard,commandId:"again",expectedRevision:"1",revision:"2",
        desired:{state:"running",demands:[{jobId:"job"}]}},2),/LOCAL_ORPHAN_UNVERIFIED/);
      assert.throws(()=>db.mutate({op:"arm",guard,expectedRevision:"1"},2),/LOCAL_ORPHAN_UNVERIFIED/);
      assert.throws(()=>db.mutate({op:"park",guard,expectedRevision:"1"},2),/LOCAL_ORPHAN_UNVERIFIED/);
      assert.equal(db.local.load(["job"]).job.done,"incomplete");

    } finally { db.close(); }
  });
}
