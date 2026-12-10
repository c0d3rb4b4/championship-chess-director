import { counter, integer } from "./contracts.js";
import { id, object } from "./wire.js";

export function repairRequest(value: unknown) {
  const v = object(value, ["workerId", "previousJournalId", "expectedDirectorCursor", "backupSha256", "incidentId"]);
  if (typeof v.backupSha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.backupSha256)) throw Error("Invalid backup digest");
  return { workerId: id(v.workerId), previousJournalId: id(v.previousJournalId),
    expectedDirectorCursor: counter(v.expectedDirectorCursor as string), backupSha256: v.backupSha256,
    incidentId: id(v.incidentId) };
}
export function generationRepair(value: unknown) {
  const v = object(value, ["format", "workerId", "previousJournalId", "expectedDirectorCursor", "backupSha256",
    "incidentId", "journalId", "restoredThrough", "utcMs"]);
  const { format, journalId, restoredThrough, utcMs, ...request } = v;
  const r = repairRequest(request);
  const next = id(journalId), through = counter(restoredThrough as string);
  if (format !== "stockfish-generation-repair-v1" || next === r.previousJournalId ||
      BigInt(through) >= BigInt(r.expectedDirectorCursor)) throw Error("Invalid generation repair");
  return { format, ...r, journalId: next, restoredThrough: through,
    utcMs: integer(utcMs as number, 0, Number.MAX_SAFE_INTEGER, "repair time") };
}
export type GenerationRepair = ReturnType<typeof generationRepair>;
export const repairMarker = (repair: GenerationRepair) =>
  ({ kind: "recording-gap", reason: "journal-generation-repair", repair, utcMs: repair.utcMs });
