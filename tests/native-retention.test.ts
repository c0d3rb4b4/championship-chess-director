import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { JournalDb } from "../src/analysis/journal-db.js";
import { compactJournal, exportJournalPage, retireJournalPage } from "../src/analysis/journal-retention.js";
import { ShadowArchive } from "../src/analysis/director/archive.js";

const now = 20 * 24 * 60 * 60 * 1000;
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "worker-retention-")), path = join(dir, "journal.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new JournalDb(path, "worker", "boot");
  const guard = db.mutate({ op: "acquire", identity: { coordinatorId: "owner", incarnationId: "director", journalId: db.journalId } }, 1).status.lease!;
  // Acquire is sequence 1 with a recent timestamp; use historical fixtures for the retention clock.
  const raw = new DatabaseSync(path);
  try { raw.prepare("UPDATE events SET payload=? WHERE seq=1").run(JSON.stringify({ kind: "acquire", utcMs: 1 })); }
  finally { raw.close(); }
  db.write([{ kind: "line", raw: "info nodes 12", utcMs: 2 }, { kind: "recording-gap", reason: "fixture", utcMs: 3 }]);
  return { dir, path, db, guard, journalId: db.journalId };
}

test("retention requires the worker lock, clean stop, correct identity and contiguous ACK", t => {
  const f = fixture(t);
  assert.throws(() => exportJournalPage(f.path, "worker", f.dir, 128, now), /locked/);
  f.db.mutate({ op: "ack", guard: f.guard, through: "2" }, 2);
  f.db.close();
  assert.throws(() => exportJournalPage(f.path, "another", f.dir, 128, now), /another worker/);
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now);
  assert.ok(result.exported); assert.equal(result.through, "2");
  const page = JSON.parse(readFileSync(result.archivePath, "utf8"));
  assert.equal(page.entries.length, 2);
  retireJournalPage(f.path, "worker", result.archivePath, now);
  const reopened = new JournalDb(f.path, "worker", "next");
  try {
    assert.equal(reopened.journalId, f.journalId);
    assert.deepEqual(reopened.page(f.journalId, "2", 10).entries.map(e => e.eventSeq), ["3"]);
    assert.throws(() => reopened.page(f.journalId, "1", 10), /HISTORY_GAP/);
    assert.throws(() => reopened.mutate({ op: "ack", guard: f.guard, through: "3" }, 3), /STALE_FENCE/);
  } finally { reopened.close(); }
});

test("export without retirement survives interruption; full retirement preserves high-water and never reuses identities", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close();
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
  let reopened = new JournalDb(f.path, "worker", "after-export");
  try { assert.equal(reopened.page(f.journalId, "0").entries.length, 3); } finally { reopened.close(); }
  assert.deepEqual(exportJournalPage(f.path, "worker", f.dir, 128, now), result);
  assert.deepEqual(retireJournalPage(f.path, "worker", result.archivePath, now), { retiredThrough: "3", duplicate: false });
  assert.deepEqual(retireJournalPage(f.path, "worker", result.archivePath, now), { retiredThrough: "3", duplicate: true });
  reopened = new JournalDb(f.path, "worker", "after-retire");
  try {
    assert.deepEqual(reopened.bounds(), { workerId: "worker", journalId: f.journalId, first: "4", last: "3" });
    assert.deepEqual(reopened.page(f.journalId, "3").entries, []);
    assert.throws(() => reopened.page(f.journalId, "0"), /HISTORY_GAP/);
    assert.equal(reopened.write([{ kind: "line", utcMs: now }]).last, "4");
    assert.equal(reopened.page(f.journalId, "3").entries[0].eventSeq, "4");
  } finally { reopened.close(); }
});

test("tampered, wrong-generation, unacknowledged and reordered archives cannot retire rows", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close();
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
  const original = JSON.parse(readFileSync(result.archivePath, "utf8"));
  const modified = join(f.dir, "modified.json");
  for (const change of [
    (p: any) => { p.journalId = "other"; },
    (p: any) => { p.entries[1].payload = JSON.stringify({ kind: "line", utcMs: 2, raw: "fabricated" }); },
    (p: any) => { p.entries.reverse(); },
    (p: any) => { p.after = "1"; },
    (p: any) => { p.cutoffUtcMs = now; },
  ]) {
    const page = structuredClone(original); change(page); writeFileSync(modified, JSON.stringify(page));
    assert.throws(() => retireJournalPage(f.path, "worker", modified, now));
  }
  const raw = new DatabaseSync(f.path);
  try { raw.exec("UPDATE control SET ack=2"); } finally { raw.close(); }
  assert.throws(() => retireJournalPage(f.path, "worker", result.archivePath, now), /ACK conflict/);
  const reopened = new JournalDb(f.path, "worker", "still-present");
  try { assert.equal(reopened.page(f.journalId, "0").entries.length, 3); } finally { reopened.close(); }
});

test("recent rows stop a prefix and retired chunks cannot leap over earlier exports", t => {
  const f = fixture(t);
  f.db.write([{ kind: "line", utcMs: now }, { kind: "line", utcMs: 4 }]);
  f.db.mutate({ op: "ack", guard: f.guard, through: "5" }, 2); f.db.close();
  const first = exportJournalPage(f.path, "worker", f.dir, 2, now); assert.ok(first.exported);
  assert.equal(first.through, "2"); retireJournalPage(f.path, "worker", first.archivePath, now);
  const second = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(second.exported);
  assert.equal(second.after, "2"); assert.equal(second.through, "3");
  retireJournalPage(f.path, "worker", second.archivePath, now);
  assert.deepEqual(exportJournalPage(f.path, "worker", f.dir, 128, now), { exported: false, after: "3", acknowledged: "5" });
  const reopened = new JournalDb(f.path, "worker", "next");
  try { assert.deepEqual(reopened.page(f.journalId, "3").entries.map(e => e.eventSeq), ["4", "5"]); }
  finally { reopened.close(); }
});

test("retirement retains exact cached results and cumulative finite accounting", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close();
  const line = { kind: "line", utcMs: 2, segment: { searchId: "S", multiPv: 1 },
    info: { rank: 1, depth: 24, whiteScore: { unit: "cp", value: 10, bound: "exact" }, pv: ["e2e4"] } };
  const raw = new DatabaseSync(f.path);
  try {
    raw.prepare("UPDATE events SET payload=? WHERE seq=2").run(JSON.stringify(line));
    raw.exec("INSERT INTO local_results VALUES('job',1,'scalar',24,2); INSERT INTO local_accounts VALUES('job',1234,'9007199254740993','complete')");
  } finally { raw.close(); }
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
  retireJournalPage(f.path, "worker", result.archivePath, now);
  const reopened = new JournalDb(f.path, "worker", "next");
  try {
    const saved = reopened.local.load(["job"]).job;
    assert.equal(saved.samples[0].row.depth, 24); assert.equal(saved.samples[0].eventSeq, "2");
    assert.equal(saved.spentMs, 1234); assert.equal(saved.nodes, "9007199254740993"); assert.equal(saved.done, "complete");
    assert.deepEqual(reopened.page(f.journalId, "3").entries, []);
    assert.throws(() => reopened.page(f.journalId, "1"), /HISTORY_GAP/);
  } finally { reopened.close(); }
});

test("unclean stop and missing sequence fail closed without retiring evidence", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close(false);
  assert.throws(() => exportJournalPage(f.path, "worker", f.dir, 128, now), /cleanly/);
  const repairedByNormalStartup = new JournalDb(f.path, "worker", "normal-recovery"); repairedByNormalStartup.close();
  const raw = new DatabaseSync(f.path);
  try { raw.exec("DELETE FROM events WHERE seq=2"); } finally { raw.close(); }
  assert.throws(() => exportJournalPage(f.path, "worker", f.dir, 128, now), /HISTORY_GAP/);
});

test("schema-three upgrade and retirement use decimal cursors beyond safe JavaScript integers", t => {
  const f = fixture(t); f.db.close();
  const large = 9007199254740993n;
  const raw = new DatabaseSync(f.path);
  try {
    raw.exec("DROP TABLE spool_archives; DROP TABLE spool_retention; PRAGMA user_version=3");
  } finally { raw.close(); }
  const upgraded = new JournalDb(f.path, "worker", "migrate"); upgraded.close();
  const seed = new DatabaseSync(f.path);
  try {
    seed.exec("DELETE FROM events");
    seed.prepare("INSERT INTO events(seq,payload) VALUES(?,?)").run(large, JSON.stringify({ kind: "line", utcMs: 1 }));
    seed.prepare("UPDATE spool_retention SET retired=?").run(large - 1n);
    seed.prepare("UPDATE control SET ack=?").run(large);
  } finally { seed.close(); }
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
  assert.equal(result.through, large.toString());
  retireJournalPage(f.path, "worker", result.archivePath, now);
  const reopened = new JournalDb(f.path, "worker", "next");
  try {
    assert.equal(reopened.bounds().last, large.toString());
    assert.equal(reopened.bounds().first, (large + 1n).toString());
    assert.equal(reopened.write([{ kind: "line", utcMs: 2 }]).last, (large + 1n).toString());
  } finally { reopened.close(); }
});

test("export pages are byte-bounded and preserve raw lifecycle and gap payloads", t => {
  const f = fixture(t);
  f.db.write(Array.from({ length: 8 }, () => ({ kind: "line", utcMs: 2, raw: "x".repeat(400_000) })));
  f.db.mutate({ op: "ack", guard: f.guard, through: "11" }, 2); f.db.close();
  const result = exportJournalPage(f.path, "worker", f.dir, 1000, now); assert.ok(result.exported);
  const bytes = readFileSync(result.archivePath);
  assert.ok(bytes.length <= 2 * 1024 * 1024); assert.ok(result.count < 11);
  const page = JSON.parse(bytes.toString());
  assert.equal(JSON.parse(page.entries[2].payload).reason, "fixture");
  retireJournalPage(f.path, "worker", result.archivePath, now);
  while (true) {
    const more = exportJournalPage(f.path, "worker", f.dir, 1000, now);
    if (!more.exported) break;
    retireJournalPage(f.path, "worker", more.archivePath, now);
  }
  const before = statSync(f.path).size;
  assert.equal(compactJournal(f.path, "worker").retiredThrough, "11");
  assert.ok(statSync(f.path).size < before / 2);
});

test("bundled local archive CLI exports and retires a stopped journal without an engine", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close();
  const run = (...args: string[]) => {
    const child = spawnSync(process.execPath, ["dist/analysis-worker.mjs", "archive", ...args], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr); return JSON.parse(child.stdout);
  };
  const exported = run("export", f.path, "worker", f.dir);
  assert.equal(exported.through, "3");
  assert.equal(run("retire", f.path, "worker", exported.archivePath).retiredThrough, "3");
  assert.equal(run("compact", f.path, "worker").retiredThrough, "3");
});

test("failed retirement rolls back row deletion, replay floor and receipt together", t => {
  const f = fixture(t);
  f.db.mutate({ op: "ack", guard: f.guard, through: "3" }, 2); f.db.close();
  const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
  const raw = new DatabaseSync(f.path);
  try { raw.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON spool_archives BEGIN SELECT RAISE(ABORT,'fixture write failure'); END"); }
  finally { raw.close(); }
  assert.throws(() => retireJournalPage(f.path, "worker", result.archivePath, now), /fixture write failure/);
  const reopened = new JournalDb(f.path, "worker", "after-failure");
  try { assert.equal(reopened.page(f.journalId, "0").entries.length, 3); } finally { reopened.close(); }
  const fix = new DatabaseSync(f.path);
  try { fix.exec("DROP TRIGGER fail_receipt"); } finally { fix.close(); }
  assert.equal(retireJournalPage(f.path, "worker", result.archivePath, now).retiredThrough, "3");
});

test("retired spool reconnects at the director's committed cursor; a restored receiver reports a gap", t => {
  const f = fixture(t), archive = new ShadowArchive(join(f.dir, "director.sqlite"), "deployment");
  const restored = new ShadowArchive(join(f.dir, "old-director.sqlite"), "deployment");
  try {
    const page = f.db.page(f.journalId, "0");
    archive.ingest("worker", f.journalId, page.entries.map(e => ({
      entry: { workerId: "worker", journalId: f.journalId, eventSeq: e.eventSeq, event: e.event }, receipt: 99 })));
    f.db.mutate({ op: "ack", guard: f.guard, through: archive.cursor("worker", f.journalId) }, 2); f.db.close();
    const result = exportJournalPage(f.path, "worker", f.dir, 128, now); assert.ok(result.exported);
    retireJournalPage(f.path, "worker", result.archivePath, now);
    const reopened = new JournalDb(f.path, "worker", "reconnect");
    try {
      assert.doesNotThrow(() => archive.reconcile("worker", f.journalId, reopened.bounds(), "3"));
      assert.throws(() => restored.reconcile("worker", f.journalId, reopened.bounds(), "3"), /HISTORY_GAP/);
      assert.equal(archive.cursor("worker", f.journalId), "3");
    } finally { reopened.close(); }
  } finally { archive.close(); restored.close(); }
});

test("writer retention is bounded, retries a failed receipt, and leaves newer unacknowledged events replayable", t => {
  const f = fixture(t);
  try {
    f.db.write(Array.from({length: 200}, () => ({kind: "line", utcMs: 2, raw: "x".repeat(2000)})));
    f.db.mutate({op: "ack", guard: f.guard, through: "202"}, 2);
    const config = {enabled: true as const, directory: f.dir, days: 7, intervalMs: 1000, minimumFreeMiB: 8};
    const connection = new DatabaseSync(f.path);
    try {
      connection.exec("CREATE TRIGGER fail_archive BEFORE INSERT ON spool_archives BEGIN SELECT RAISE(ABORT,'injected'); END");
      assert.equal(f.db.retain(config, now).state, "failed");
      assert.equal(f.db.bounds().first, "1");
      connection.exec("DROP TRIGGER fail_archive; PRAGMA wal_checkpoint(TRUNCATE)");
      const before = f.db.storage();
      assert.equal(f.db.retain(config, now + 500).retired, 128);
      assert.ok(f.db.storage().reusableBytes > before.reusableBytes);
      assert.equal(f.db.storage().mainBytes, before.mainBytes);
      assert.equal(f.db.retain(config, now).retired, 74);
      assert.equal(f.db.retain(config, now).retired, 0);
      assert.equal(f.db.page(f.journalId, "202").entries[0].eventSeq, "203");
      assert.equal(connection.prepare("SELECT count(*) n FROM spool_archives").get()?.n, 2);
    } finally { connection.close(); }
  } finally { f.db.close(); }
});
