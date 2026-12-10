import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import test from "node:test";
import { digest } from "../src/analysis/contracts.js";
import { ShadowArchive } from "../src/analysis/director/archive.js";
import { exportCentralHistory } from "../src/analysis/director/history-export.js";
import { exportCentralRaw, retireCentralRaw } from "../src/analysis/director/raw-archive.js";

const now = 40 * 86_400_000;
const segment = { searchId: "segment", positionKey: "full-history", analysisProfileId: "profile" };
const score = { unit: "cp", value: -42, bound: "upper" };
const scoredLine = {
  kind: "line", segment, utcMs: 1, raw: "info depth 25 multipv 2 score cp -42 upperbound pv e2e4",
  info: { depth: 25, rank: 2, whiteScore: score, pv: ["e2e4"] },
};
const terminalLine = { kind: "line", segment, utcMs: 2, raw: "bestmove e2e4 ponder e7e5" };
const end = { kind: "end", segment, utcMs: 3, reason: "interrupted" };

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "native-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "analysis.sqlite");
  const archive = new ShadowArchive(path, "deployment");
  const ingest = (workerId: string, journalId: string, events: { kind: string; [field: string]: unknown }[]) => {
    const rows = events.map((event, index) => ({
      entry: { workerId, journalId, eventSeq: String(index + 1), event }, receipt: index + 10,
    }));
    for (let start = 0; start < rows.length; start += 32)
      archive.ingest(workerId, journalId, rows.slice(start, start + 32));
  };
  const read = (section: string, after?: string) => exportCentralHistory(path, "deployment", dir, section, after);
  return { archive, dir, path, ingest, read };
}

function page(result: ReturnType<typeof exportCentralHistory>) {
  assert.ok(result.exported);
  const bytes = readFileSync(result.archivePath);
  assert.ok(bytes.length <= 2 * 1024 * 1024);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), result.sha256);
  return JSON.parse(bytes.toString());
}

test("history export preserves normalized provenance, terminal evidence and gaps across raw retirement", t => {
  const f = fixture(t);
  try {
    f.ingest("worker", "old", [scoredLine, terminalLine, end]);
    f.archive.gap("worker", "old", "incompatible-cursor", { first: "7" });
    f.ingest("worker", "next", [{ kind: "recording-gap", reason: "fixture" }]);
    assert.throws(() => f.read("observations"), /locked/);
  } finally { f.archive.close(); }
  assert.throws(() => exportCentralHistory(f.path, "other", f.dir, "observations"), /WRONG_DEPLOYMENT/);
  const before = f.read("observations");
  const observations = page(before).entries;
  const initial = observations.find((row: { key: string[] }) => row.key.join("/") === "worker/old/1");
  const { raw, ...normalized } = scoredLine;
  assert.deepEqual(initial, { key: ["worker", "old", "1"], firstReceipt: 10,
    originalFingerprint: digest([scoredLine]), ...segment, event: normalized });
  assert.deepEqual(observations.map((row: { event: object }) => row.event), [
    { kind: "recording-gap", reason: "fixture" }, normalized, terminalLine, end,
  ]);
  const gap = page(f.read("gaps")).entries[0];
  assert.deepEqual(gap.key, ["worker", "old", "3", "incompatible-cursor"]);
  assert.equal(typeof gap.observedAt, "number");
  assert.deepEqual(gap.details, { first: "7" });
  assert.deepEqual(page(f.read("cursors")).entries, [
    { key: ["worker", "next"], committedThrough: "1" }, { key: ["worker", "old"], committedThrough: "3" },
  ]);

  const rawPage = exportCentralRaw(f.path, "deployment", f.dir, 30, undefined, now);
  assert.ok(rawPage.exported);
  retireCentralRaw(f.path, "deployment", rawPage.archivePath, 30, now);
  unlinkSync(rawPage.archivePath);
  const db = new DatabaseSync(f.path);
  try {
    const snapshot = readFileSync(f.path);
    const tables = ["observations", "streams", "gaps", "projection_delivery_evidence", "analysis_projection_outbox"];
    const tableRows = () => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const original = tableRows();
    assert.deepEqual(f.read("observations"), before);
    assert.deepEqual(tableRows(), original);
    assert.deepEqual(readFileSync(f.path), snapshot);
  } finally { db.close(); }
});

test("history export CLI resumes bounded pages without skipping entries or replacing a corrupt page", t => {
  const f = fixture(t);
  try {
    f.ingest("worker", "a", Array.from({ length: 130 }, () => end));
    f.ingest("worker", "b", Array.from({ length: 6 }, () => ({ ...end, detail: "é".repeat(300_000) })));
  } finally { f.archive.close(); }
  const first = f.read("observations");
  assert.ok(first.exported && first.continuation);
  assert.equal(first.count, 128);
  assert.throws(() => f.read("gaps", first.continuation), /Invalid history continuation/);
  assert.throws(() => f.read("observations", '{"key":[]}'), /Invalid history continuation/);
  assert.throws(() => f.read("constructor"), /Expected history section/);
  assert.deepEqual(f.read("gaps"), { exported: false });

  const keys: string[][] = page(first).entries.map((row: { key: string[] }) => row.key);
  const cli = process.env.ANALYSIS_TEST_ARCHIVE_CLI;
  const entry = cli ? [cli] : ["--import", "tsx", "src/analysis/director/archive-cli.ts"];
  let continuation: string | undefined = first.continuation;
  while (continuation) {
    const child: SpawnSyncReturns<string> = spawnSync(process.execPath, [...entry, "export-history", f.path,
      "deployment", f.dir, "observations", continuation], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr);
    const result: ReturnType<typeof exportCentralHistory> = JSON.parse(child.stdout);
    const second = page(result);
    assert.deepEqual(second.after, keys.at(-1));
    keys.push(...second.entries.map((row: { key: string[] }) => row.key));
    continuation = result.exported ? result.continuation : undefined;
  }
  assert.deepEqual(keys, [
    ...Array.from({ length: 130 }, (_, i) => ["worker", "a", String(i + 1)]).sort((a, b) =>
      Buffer.compare(Buffer.from(a[2]), Buffer.from(b[2]))),
    ...Array.from({ length: 6 }, (_, i) => ["worker", "b", String(i + 1)]),
  ]);
  writeFileSync(first.archivePath, "corrupt");
  assert.throws(() => f.read("observations"), /Archive verification failed/);
  assert.equal(readFileSync(first.archivePath, "utf8"), "corrupt");
});
