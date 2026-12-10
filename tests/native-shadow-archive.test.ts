import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShadowArchive } from "../src/analysis/director/archive.js";

test("shadow replay commits observations and cursor together, retains first receipt, and records holes or competing content", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shadow-archive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "archive"),
    w = "w",
    j = "j";
  const entry = (seq: string) => ({ workerId: w, journalId: j, eventSeq: seq, event: { kind: "line", utcMs: 4 } });
  let archive = new ShadowArchive(path, "owner");
  try {
    assert.throws(() => new ShadowArchive(path, "other"), /locked/);
    archive.ingest(w, j, [{ entry: entry("1"), receipt: 200 }]);
    archive.close();
    archive = new ShadowArchive(path, "owner");
    archive.ingest(w, j, [{ entry: entry("1"), receipt: 500 }]);
    assert.throws(
      () =>
        archive.ingest(w, j, [
          { entry: entry("2"), receipt: 500 },
          { entry: entry("4"), receipt: 501 },
        ]),
      /HISTORY_GAP/,
    );
    assert.equal(archive.cursor(w, j), "1");
    assert.throws(
      () => archive.ingest(w, j, [{ entry: { ...entry("1"), event: { kind: "changed" } }, receipt: 600 }]),
      /EVENT_CONFLICT/,
    );
    assert.throws(() => archive.reconcile(w, j, { first: "0", last: "0" }, "0"), /HISTORY_GAP/);
    assert.throws(() => archive.reconcile(w, j, { first: "1", last: "4" }, "2"), /HISTORY_GAP/);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT receipt FROM observations").get()!.receipt, 200);
      assert.equal(db.prepare("SELECT count(*) n FROM observations").get()!.n, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM gaps").get()!.n, 3);
    } finally {
      db.close();
    }
  } finally {
    archive.close();
  }
});

test("central archive pressure preserves the last committed receipt and stops ingesting", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shadow-pressure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = new ShadowArchive(join(dir, "archive"), "owner", 1);
  try {
    let seq = 0;
    assert.throws(() => {
      for (; seq < 100; seq++)
        archive.ingest("w", "j", [
          {
            entry: {
              workerId: "w",
              journalId: "j",
              eventSeq: String(seq + 1),
              event: { kind: "line", raw: "s".repeat(50000) },
            },
            receipt: 100 + seq,
          },
        ]);
    }, /ARCHIVE_PRESSURE/);
    assert.ok(seq > 0);
    assert.equal(archive.cursor("w", "j"), String(seq));
  } finally {
    archive.close();
  }
});
