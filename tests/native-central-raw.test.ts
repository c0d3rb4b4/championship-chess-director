import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ShadowArchive } from "../src/analysis/director/archive.js";
import { centralRawInventory, compactCentralArchive, exportCentralRaw, retireCentralRaw, verifyCentralRaw } from "../src/analysis/director/raw-archive.js";

const deployment = "broadcast";
const day = 86_400_000;
const now = 100 * day;
const info = { kind: "line", raw: "info depth 15 score cp 17 pv e2e4",
  info: { depth: 15, whiteScore: { value: 17, bound: "exact" }, pv: ["e2e4"] } };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "central-raw-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "analysis.sqlite");
  const open = () => new ShadowArchive(path, deployment);
  const write = (events: { event: typeof info | { kind: string; raw?: string }; receipt?: number; seq?: string }[],
                 workerId = "worker", journalId = "journal") => {
    const archive = open();
    try {
      archive.ingest(workerId, journalId, events.map(({ event, receipt, seq }, i) => ({
        entry: { workerId, journalId, eventSeq: seq ?? String(i + 1), event },
        receipt: receipt ?? day,
      })));
    } finally { archive.close(); }
  };
  const inspect = (sql: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  const exportPage = (after?: string) => exportCentralRaw(path, deployment, directory, 30, after, now);
  const retirePage = (file: string) => retireCentralRaw(path, deployment, file, 30, now);
  return { directory, path, open, write, inspect, exportPage, retirePage };
}

test("central raw retirement preserves normalized history, first receipt and original replay identity", t => {
  const f = fixture(t);
  f.write([{ event: info }, { event: { kind: "line", raw: "bestmove e2e4" } },
    { event: { kind: "recording-gap" } }, { event: info, receipt: now - day }]);
  f.write([{ event: info }], "worker", "old-journal");
  const before = f.inspect("SELECT * FROM observations ORDER BY journal,seq");
  const page = f.exportPage();
  assert.ok(page.exported);
  const manifest = JSON.parse(readFileSync(page.archivePath, "utf8"));
  assert.equal(page.count, 2);
  assert.deepEqual(manifest.entries.map((e: { key: string[] }) => e.key), [["worker", "journal", "1"], ["worker", "old-journal", "1"]]);
  assert.deepEqual(f.inspect("SELECT * FROM observations ORDER BY journal,seq"), before);
  assert.equal(f.retirePage(page.archivePath).duplicate, false);
  const records = f.inspect("SELECT * FROM observations ORDER BY journal,seq");
  for (const [i, original] of before.entries()) {
    const { payload, ...identity } = records[i];
    const { payload: previous } = original;
    assert.deepEqual({ ...identity, payload: previous }, { ...original });
    if (original.seq === "1") assert.deepEqual(JSON.parse(String(payload)), {
      kind: "line", info: info.info, centralRawArchive: 1,
    });
    else assert.equal(payload, previous);
  }
  assert.deepEqual(centralRawInventory(f.path, deployment).receipts.map(r => [r.id, r.sha256, r.entries]), [[1, page.sha256, 2]]);
  f.write([{ event: info, receipt: now, seq: "1" }]);
  assert.throws(() => f.write([{ event: { ...info, raw: "info depth 16" }, seq: "1" }]), /EVENT_CONFLICT/);
  const archive = f.open();
  try {
    assert.equal(archive.cursor("worker", "journal"), "4");
    assert.equal(archive.cursor("worker", "old-journal"), "1");
    archive.reconcile("worker", "journal", { first: "5", last: "4" }, "4");
  } finally { archive.close(); }
  assert.equal(f.retirePage(page.archivePath).duplicate, true);
  assert.equal(f.exportPage().exported, false);
  assert.equal(verifyCentralRaw(f.path, deployment, 1).count, 2);
  const backup = join(f.directory, "backup");
  mkdirSync(backup);
  const copy = join(backup, page.sha256 + ".central-raw.json");
  writeFileSync(copy, readFileSync(page.archivePath));
  rmSync(page.archivePath);
  assert.throws(() => verifyCentralRaw(f.path, deployment, 1), /ENOENT/);
  assert.equal(verifyCentralRaw(f.path, deployment, 1, copy).sha256, page.sha256);
  const db = new DatabaseSync(f.path);
  try { db.exec("UPDATE observations SET receipt=30 WHERE seq='1'"); } finally { db.close(); }
  assert.throws(() => verifyCentralRaw(f.path, deployment, 1, copy), /Retired observation evidence mismatch/);
});

test("central raw retirement rolls back every row and its receipt on a failed update", t => {
  const f = fixture(t);
  f.write([{ event: info }, { event: info }]);
  const page = f.exportPage();
  assert.ok(page.exported);
  const db = new DatabaseSync(f.path);
  db.exec(`CREATE TRIGGER injected BEFORE UPDATE ON observations
    WHEN old.seq='2' BEGIN SELECT RAISE(ABORT,'injected retirement failure'); END;`);
  db.close();
  const before = f.inspect("SELECT * FROM observations");
  assert.throws(() => f.retirePage(page.archivePath), /injected retirement failure/);
  assert.deepEqual(f.inspect("SELECT * FROM observations"), before);
  assert.deepEqual(centralRawInventory(f.path, deployment).receipts, []);
  const repair = new DatabaseSync(f.path);
  repair.exec("DROP TRIGGER injected");
  repair.close();
  assert.equal(f.retirePage(page.archivePath).count, 2);
});

test("central raw export and retirement reject wrong identity, live writer, altered bytes and forged receipt", t => {
  const f = fixture(t);
  f.write([{ event: info }]);
  const page = f.exportPage();
  assert.ok(page.exported);
  assert.throws(() => exportCentralRaw(f.path, "other", f.directory, 30, undefined, now), /WRONG_DEPLOYMENT/);
  assert.throws(() => retireCentralRaw(f.path, deployment, page.archivePath, 31, now), /Invalid archive cutoff/);
  const live = f.open();
  try {
    assert.throws(() => f.exportPage(), /locked/);
    assert.throws(() => f.retirePage(page.archivePath), /locked/);
    assert.throws(() => compactCentralArchive(f.path, deployment), /locked/);
  } finally { live.close(); }
  const bytes = readFileSync(page.archivePath);
  writeFileSync(page.archivePath, Buffer.concat([bytes, Buffer.from(" ")]));
  assert.throws(() => f.retirePage(page.archivePath), /digest/);
  assert.throws(() => f.exportPage(), /verification failed/);
  writeFileSync(page.archivePath, bytes);
  const manifest = JSON.parse(bytes.toString("utf8"));
  manifest.entries[0].firstReceipt++;
  const forged = JSON.stringify(manifest);
  const forgedPath = join(f.directory, createHash("sha256").update(forged).digest("hex") + ".central-raw.json");
  writeFileSync(forgedPath, forged);
  assert.throws(() => f.retirePage(forgedPath), /evidence mismatch/);
  assert.deepEqual(centralRawInventory(f.path, deployment).receipts, []);
  assert.equal(f.retirePage(page.archivePath).duplicate, false);
});

test("central raw scan advances even at empty pages and does not skip a row at the byte limit", t => {
  const f = fixture(t);
  f.write(Array.from({ length: 128 }, () => ({ event: { kind: "start" } })), "a");
  const large = { ...info, raw: "info " + "x".repeat(30_000) };
  f.write(Array.from({ length: 80 }, () => ({ event: large })), "b");
  const empty = f.exportPage();
  assert.deepEqual(empty, { exported: false, scanned: 128, continuation: '["a","journal","99"]' });
  const first = f.exportPage(empty.continuation);
  assert.ok(first.exported && first.continuation);
  assert.ok(readFileSync(first.archivePath).length <= 2 * 1024 * 1024);
  f.retirePage(first.archivePath);
  const second = f.exportPage(first.continuation);
  assert.ok(second.exported && !second.continuation);
  assert.equal(first.count + second.count, 80);
  f.retirePage(second.archivePath);
  assert.ok(compactCentralArchive(f.path, deployment).mainBytes < 500_000);
});

test("central archive operator CLI publishes a page, retires it and shows the durable receipt", t => {
  const f = fixture(t);
  f.write([{ event: info }]);
  const cli = process.env.ANALYSIS_TEST_ARCHIVE_CLI;
  const entry = cli ? [cli] : ["--import", "tsx", "src/analysis/director/archive-cli.ts"];
  const run = (op: string, ...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [...entry, op, f.path, deployment, ...args], { encoding: "utf8" }));
  const page = run("export", f.directory);
  assert.equal(page.count, 1);
  assert.equal(run("retire", page.archivePath).duplicate, false);
  assert.equal(run("inventory").receipts[0].sha256, page.sha256);
  assert.equal(run("verify", "1").count, 1);
  assert.ok(run("compact").mainBytes > 0);
  const failed = spawnSync(process.execPath, [...entry, "export", f.path, deployment, f.directory, "0"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr.toString(), /Invalid raw retention days/);
});

test("scheduled retirement persists the bounded scan and preserves evidence when the archive volume is unavailable", t => {
  const f = fixture(t);
  f.write(Array.from({ length: 128 }, () => ({ event: { kind: "start" } })), "a");
  f.write([{ event: info }], "b");
  const target = join(f.directory, "export");
  const config = { enabled: true as const, directory: target, days: 30, intervalMs: 1000, minimumFreeMiB: 8 };
  const before = f.inspect("SELECT receipt,fingerprint FROM observations");
  let live = f.open();
  try {
    assert.equal(live.retain(config, now).state, "failed");
    mkdirSync(target);
    assert.equal(live.retain({...config, minimumFreeMiB: Number.MAX_SAFE_INTEGER}, now).state, "disk-pressure");
    assert.equal(live.retain(config, now).retired, 0);
  } finally { live.close(); }
  live = f.open();
  try {
    assert.equal(live.retain(config, now).retired, 1);
    assert.equal(live.cursor("b", "journal"), "1");
    assert.equal(live.retain(config, now).retired, 0);
  } finally { live.close(); }
  assert.deepEqual(f.inspect("SELECT receipt,fingerprint FROM observations"), before);
  assert.equal(verifyCentralRaw(f.path, deployment, 1).count, 1);
});
