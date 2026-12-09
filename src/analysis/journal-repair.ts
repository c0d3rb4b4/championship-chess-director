import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { generationRepair, repairRequest } from "./generation-repair.js";
import { JournalDb } from "./journal-db.js";
import { stopped } from "./journal-retention.js";

function backupDigest(path: string) {
  if ((lstatSync(path + "-wal", {throwIfNoEntry: false})?.size ?? 0) !== 0)
    throw Error("Use a standalone checkpointed journal backup");
  const hash = createHash("sha256"), bytes = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, "r");
  try {
    let length: number;
    while ((length = readSync(fd, bytes)) > 0) hash.update(bytes.subarray(0, length));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

export function repairWorkerGeneration(source: string, target: string, value: unknown, now = Date.now()) {
  if (!isAbsolute(target)) throw Error("Use an absolute new journal path");
  const request = repairRequest(value);
  return stopped(source, request.workerId, (db, old) => {
    if (old !== request.previousJournalId) throw Error("Wrong restored journal generation");
    if (backupDigest(source) !== request.backupSha256) throw Error("Restored backup digest mismatch");
    const through = String(db.prepare("SELECT CAST(seq AS TEXT) n FROM sqlite_sequence WHERE name='events'").get()?.n ?? "0");
    const record = generationRepair({format:"stockfish-generation-repair-v1", ...request,
      journalId:randomUUID(), restoredThrough:through, utcMs:now});
    const existing = lstatSync(target, {throwIfNoEntry:false});
    if (existing) {
      return stopped(target, request.workerId, (previous, journal) => {
        if (!previous.prepare("SELECT 1 FROM sqlite_schema WHERE name='generation_origin'").get())
          throw Error("Target journal already exists");
        const row = previous.prepare("SELECT payload FROM generation_origin").get();
        if (!row) throw Error("Target journal already exists");
        const saved = generationRepair(JSON.parse(String(row.payload)));
        if (journal !== saved.journalId ||
            JSON.stringify(saved) !== JSON.stringify({...record, journalId:journal, utcMs:saved.utcMs}))
          throw Error("Target journal has different repair provenance");
        return saved;
      }, false, true);
    }

    // Build a complete standalone file in the destination filesystem. Publishing
    // with link prevents a competing maintenance run from replacing a winner.
    const scratch = mkdtempSync(join(dirname(target), ".journal-repair-"));
    try {
      const staged = join(scratch, "journal.sqlite");
      writeFileSync(staged, "", {mode:0o600, flag:"wx"});
      const fresh = new JournalDb(staged, request.workerId, randomUUID(), undefined, record);
      fresh.close();
      const file = openSync(staged, "r+");
      try { fsyncSync(file); } finally { closeSync(file); }
      linkSync(staged, target);
      if (process.platform !== "win32") {
        const directory = openSync(dirname(target), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
      return record;
    } finally { rmSync(scratch, {recursive:true, force:true}); }
  }, false, true);
}
