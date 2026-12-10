import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { counter, digest, integer } from "../contracts.js";
import { withStoppedArchive } from "./archive-lock.js";
import { recoveryPageSize } from "./projection-recovery.js";
import { alternativesId, isAlternatives, projectionId, type Disposition, type ShadowProjection } from "./projection.js";
import { sceneProjectionId } from "./scene-projection.js";

const format = "stockfish-projection-evidence-v1";
const maxBytes = 2 * 1024 * 1024;
const hash = /^[a-f0-9]{64}$/;
type Evidence = { id: string; fingerprint: string; payload: string; disposition: Disposition };
type Page = { format: typeof format; deployment: string; entries: Evidence[] };

function openDatabase(path: string, readOnly: boolean) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute database path");
  return new DatabaseSync(path, { readOnly });
}

function validate(entry: Evidence) {
  const item: ShadowProjection = JSON.parse(entry.payload);
  if (!hash.test(entry.id) || item.id !== entry.id || digest([item]) !== entry.fingerprint ||
      !["accepted", "superseded"].includes(entry.disposition)) throw Error("PROJECTION_EVIDENCE_CONFLICT");
  const binding = item.binding;
  const scene = "kind" in item && item.kind === "local-scene-score";
  if ("kind" in item && !scene && !isAlternatives(item)) throw Error("INVALID_PROJECTION_EVIDENCE");
  const expectedId = scene ? sceneProjectionId(item) : isAlternatives(item) ? alternativesId(item) :
    projectionId(item.worker, item.journal, counter(item.seq), binding, item.profile);
  integer(item.firstReceipt, 0, Number.MAX_SAFE_INTEGER, "first receipt");
  integer(item.eligibleAt, 0, Number.MAX_SAFE_INTEGER, "eligibility");
  integer(binding.authorityEligibleAt, 0, Number.MAX_SAFE_INTEGER, "authority eligibility");
  integer(binding.delayMs, 0, Number.MAX_SAFE_INTEGER, "delay");
  if (expectedId !== entry.id ||
      item.eligibleAt !== Math.max(binding.authorityEligibleAt, item.firstReceipt + binding.delayMs))
    throw Error("INVALID_PROJECTION_EVIDENCE");
  return { item, source: scene ? "native-local-scene-shadow" :
    isAlternatives(item) ? "native-local-alternatives-shadow" : "native-deep-shadow" };
}

function verifyReceipt(db: DatabaseSync, entry: Evidence) {
  const { item, source } = validate(entry);
  const row = db.prepare(`SELECT r.fingerprint,r.event_id,e.payload,e.source,e.epoch,e.identity,e.root,e.received_ms,e.eligible_ms
    FROM deep_projection_receipts r LEFT JOIN feed_events e ON e.id=r.event_id WHERE r.id=?`).get(entry.id);
  if (!row) throw Error("PROJECTION_RECEIPT_MISSING");
  if (row.fingerprint !== entry.fingerprint ||
      (row.event_id === null ? "superseded" : "accepted") !== entry.disposition)
    throw Error("PROJECTION_EVIDENCE_CONFLICT");
  if (row.event_id === null) return;
  if (row.source !== source || row.epoch !== item.binding.selectionEpoch ||
      row.root !== item.binding.authorityRootId || digest([row.identity]) !== item.binding.gameIdentity ||
      row.received_ms !== item.firstReceipt || row.eligible_ms !== item.eligibleAt ||
      typeof row.payload !== "string" || digest([JSON.parse(row.payload)]) !== entry.fingerprint)
    throw Error("PROJECTION_EVENT_MISMATCH");
}

function validateIds(ids: string[]) {
  if (!ids.length || ids.length > recoveryPageSize || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !hash.test(id)))
    throw Error("Expected up to 32 distinct projection IDs");
}

export function exportProjectionEvidence(archivePath: string, deployment: string, broadcastPath: string, ids: string[]) {
  validateIds(ids);
  const archive = openDatabase(archivePath, true);
  let broadcast: DatabaseSync | undefined;
  try {
    broadcast = openDatabase(broadcastPath, true);
    const receiver = broadcast;
    archive.exec("BEGIN");
    receiver.exec("BEGIN");
    if (archive.prepare("SELECT deployment FROM shadow_owner WHERE singleton=1").get()?.deployment !== deployment)
      throw Error("WRONG_DEPLOYMENT");
    const lookup = archive.prepare("SELECT id,fingerprint,payload,disposition FROM projection_delivery_evidence WHERE id=?");
    const entries = [...ids].sort().map(id => {
      const row = lookup.get(id);
      if (!row) throw Error("PROJECTION_EVIDENCE_MISSING");
      // A paired backup may be from after the receiver committed but before the
      // sender settled. The receipt decides the disposition for a pending envelope.
      const receipt = receiver.prepare("SELECT event_id FROM deep_projection_receipts WHERE id=?").get(id);
      if (!receipt) throw Error("PROJECTION_RECEIPT_MISSING");
      const disposition = receipt.event_id === null ? "superseded" : "accepted";
      if (row.disposition !== null && row.disposition !== disposition) throw Error("PROJECTION_EVIDENCE_CONFLICT");
      const entry: Evidence = { id, fingerprint: String(row.fingerprint), payload: String(row.payload), disposition };
      verifyReceipt(receiver, entry);
      return entry;
    });
    const page: Page = { format, deployment, entries };
    const sha256 = digest([page]);
    const result = { sha256, page };
    if (Buffer.byteLength(JSON.stringify(result)) + 1 > maxBytes) throw Error("Projection evidence page exceeds size limit");
    return result;
  } finally {
    try { broadcast?.close(); } finally { archive.close(); }
  }
}

function readPage(path: string, expectedSha256: string, deployment: string): Page {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute evidence file");
  const fd = openSync(path, "r");
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  try {
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
  } finally { closeSync(fd); }
  if (!length || length > maxBytes || !hash.test(expectedSha256)) throw Error("Invalid evidence page or digest");
  const { sha256, page } = JSON.parse(bytes.toString("utf8", 0, length));
  if (page?.format !== format || page.deployment !== deployment || !Array.isArray(page.entries) ||
      sha256 !== expectedSha256 || digest([page]) !== expectedSha256) throw Error("Invalid evidence page or digest");
  validateIds(page.entries.map((entry: Evidence) => entry.id));
  return page;
}

export function importProjectionEvidence(archivePath: string, deployment: string, broadcastPath: string,
                                         file: string, sha256: string, incident: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(incident)) throw Error("Invalid repair incident");
  const page = readPage(file, sha256, deployment);
  return withStoppedArchive(archivePath, deployment, db => {
    const broadcast = openDatabase(broadcastPath, false);
    try {
      // Hold receiver receipts stable until the archive commits. No receiver writes.
      broadcast.exec("BEGIN IMMEDIATE");
      db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS projection_evidence_repairs(
          digest TEXT PRIMARY KEY, incident TEXT NOT NULL, imported_ms INTEGER NOT NULL, ids TEXT NOT NULL)`);
        const prior = db.prepare("SELECT incident FROM projection_evidence_repairs WHERE digest=?").get(sha256);
        if (prior && prior.incident !== incident) throw Error("PROJECTION_REPAIR_INCIDENT_CONFLICT");
        const insert = db.prepare("INSERT INTO projection_delivery_evidence VALUES(?,?,?,?)");
        let imported = 0;
        for (const entry of page.entries) {
          verifyReceipt(broadcast, entry);
          const rows = db.prepare(`SELECT payload,disposition,fingerprint,1 AS ledger FROM projection_delivery_evidence WHERE id=?
            UNION ALL SELECT payload,disposition,NULL,0 FROM analysis_projection_outbox WHERE id=?
            UNION ALL SELECT payload,disposition,NULL,0 FROM scene_outbox WHERE id=?`).all(entry.id, entry.id, entry.id);
          if (rows.some(row => digest([JSON.parse(String(row.payload))]) !== entry.fingerprint ||
              (row.ledger === 1 && row.fingerprint !== entry.fingerprint) ||
              (row.disposition !== null && row.disposition !== entry.disposition)))
            throw Error("PROJECTION_EVIDENCE_CONFLICT");
          if (!rows.some(row => row.ledger === 1)) {
            insert.run(entry.id, entry.fingerprint, entry.payload, entry.disposition);
            imported++;
          }
        }
        if (!prior) db.prepare("INSERT INTO projection_evidence_repairs VALUES(?,?,?,?)")
          .run(sha256, incident, Date.now(), JSON.stringify(page.entries.map(entry => entry.id)));
        db.exec("COMMIT");
        return { imported, sha256, incident };
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    } finally { broadcast.close(); }
  });
}
