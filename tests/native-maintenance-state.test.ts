import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { JournalDb } from "../src/analysis/journal-db.js";
import { maintenanceMode } from "../src/analysis/maintenance-state.js";

test("managed dirty boots require a fresh node-local one-use reconciliation proof", t => {
  const dir = mkdtempSync(join(tmpdir(), "analysis-maintenance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "journal"), state = join(dir, "maintenance");
  const write = (target: string, enabled: boolean, generation = "a".repeat(32)) =>
    writeFileSync(target, JSON.stringify({ version: 1, workerId: "worker", enabled, generation }), { mode: 0o600 });
  const start = (boot: string) => new JournalDb(path, "worker", boot, 1024, undefined, state);
  write(state, false);
  assert.equal(maintenanceMode(state, "worker"), "inhibited");
  assert.throws(() => start("inhibited"), /MAINTENANCE_INHIBITED/);
  write(state, true);
  start("first").close(false);
  assert.throws(() => start("unclean"), /ORPHAN_RECONCILIATION_REQUIRED/);
  write(state + ".reconciled", true, "b".repeat(32));
  assert.throws(() => start("wrong-proof"), /ORPHAN_PROOF_CONFLICT/);
  write(state + ".reconciled", true);
  const recovered = start("reconciled");
  assert.equal(recovered.page(recovered.journalId, "0").entries[0].event.kind, "recording-gap");
  recovered.close(false);
  assert.throws(() => start("proof-consumed"), /ORPHAN_RECONCILIATION_REQUIRED/);
});
