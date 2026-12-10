import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { counter, integer } from "./contracts.js";

import { archivePageMaxBytes as maxBytes, readArchive, syncDirectory, writeArchive } from "./director/archive-page-file.js";

const weekMs = 7 * 24 * 60 * 60 * 1000;
type Entry = { eventSeq: string; payload: string };
interface ExportPage {
  format: "stockfish-worker-archive-v1";
  workerId: string; journalId: string; after: string; through: string;
  cutoffUtcMs: number; entries: Entry[];
}
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Schema 4 preserves a logical high-water cursor even after every replay row is retired.
// Pinned local result rows can remain physically present below the replay floor.
export function retentionSchema(db: DatabaseSync, version: 4 | 5 = 4) {
  db.exec(`CREATE TABLE IF NOT EXISTS spool_retention (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), retired INTEGER NOT NULL);
    INSERT OR IGNORE INTO spool_retention VALUES(1,0);
    CREATE TABLE IF NOT EXISTS spool_archives (
      through INTEGER PRIMARY KEY, after INTEGER NOT NULL, sha256 TEXT NOT NULL,
      archive_path TEXT NOT NULL, retired_utc_ms INTEGER NOT NULL);
    PRAGMA user_version=${version};`);
}

// Local-console maintenance only: share the worker's exclusive SQLite lock, never
// take its lease or start a UCI process. Refuse an unclean shutdown rather than repair it.
export function stopped<T>(path: string, workerId: string, work: (db: DatabaseSync, journalId: string) => T, compact = false, readOnly = false): T {
  if (!isAbsolute(path)) throw Error("Use an absolute journal path");
  if (!lstatSync(path).isFile()) throw Error("Journal must be a regular file");
  const lock = new DatabaseSync(path + ".lock");
  let db: DatabaseSync | undefined;
  try {
    lock.exec("BEGIN EXCLUSIVE");
    db = new DatabaseSync(path, { readOnly });
    db.exec(readOnly ? "BEGIN" : "PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get()!.user_version;
    if (version !== 3 && version !== 4 && version !== 5) throw Error("Unsupported journal schema");
    const identity = db.prepare("SELECT worker,journal FROM identity WHERE singleton=1").get();
    if (!identity || identity.worker !== workerId) throw Error("Journal belongs to another worker");
    if (db.prepare("SELECT 1 FROM session").get() || db.prepare("SELECT 1 FROM active_searches").get() ||
        db.prepare("SELECT 1 FROM local_dispatch").get() ||
        db.prepare("SELECT 1 FROM local_allocation WHERE parked=0 OR orphan=1").get())
      throw Error("Stop and park the worker cleanly before archive maintenance");
    if (!readOnly) retentionSchema(db, version === 5 ? 5 : 4);
    const result = work(db, String(identity.journal));
    db.exec("COMMIT");
    if (compact) db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
    return result;
  } catch (error) {
    try { db?.exec("ROLLBACK"); } catch { /* retain original error */ }
    throw error;
  } finally { db?.close(); lock.close(); }
}

// Explicit because VACUUM may require substantial temporary space and time.
// Retirement itself only makes pages reusable; it does not promise a smaller file.
export function compactJournal(path: string, workerId: string) {
  const result = stopped(path, workerId, db => ({ retiredThrough: floor(db) }), true);
  return { ...result, mainBytes: statSync(path).size };
}

function floor(db: DatabaseSync) {
  return String(db.prepare("SELECT CAST(retired AS TEXT) n FROM spool_retention WHERE singleton=1").get()!.n);
}
function ack(db: DatabaseSync) {
  return String(db.prepare("SELECT CAST(ack AS TEXT) n FROM control WHERE singleton=1").get()!.n);
}

// Each export is bounded, immutable and includes every raw payload in sequence order.
// Nothing is retired here. A crash after file creation leaves a harmless reusable export.
export function exportJournalPage(path: string, workerId: string, directory: string, limit = 128, nowUtcMs = Date.now()) {
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) throw Error("Use an existing absolute archive directory");
  integer(limit, 1, 1000, "archive page size");
  integer(nowUtcMs, weekMs, Number.MAX_SAFE_INTEGER, "archive clock");
  return stopped(path, workerId, (db, journalId) => exportWorkerRaw(db, workerId, journalId, directory, limit, nowUtcMs - weekMs));
}

function exportWorkerRaw(db: DatabaseSync, workerId: string, journalId: string, directory: string, limit: number, cutoffUtcMs: number) {
  const after = floor(db), entries: Entry[] = [];
  const page: ExportPage = { format: "stockfish-worker-archive-v1", workerId, journalId,
    after, through: after, cutoffUtcMs, entries };
  let size = Buffer.byteLength(JSON.stringify(page));
  for (const row of db.prepare(`SELECT CAST(seq AS TEXT) seq,payload FROM events
      WHERE events.seq>? AND events.seq<=? ORDER BY events.seq LIMIT ?`).iterate(BigInt(after), BigInt(ack(db)), limit)) {
    const eventSeq = String(row.seq), payload = String(row.payload);
    if (BigInt(eventSeq) !== BigInt(after) + BigInt(entries.length) + 1n) throw Error("HISTORY_GAP");
    const utcMs = JSON.parse(payload).utcMs;
    // A recent or unclassifiable row stops the prefix; never leap over it.
    if (!Number.isSafeInteger(utcMs) || utcMs > page.cutoffUtcMs) break;
    const entry = { eventSeq, payload };
    const added = Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0) + eventSeq.length - page.through.length;
    if (size + added > maxBytes) break;
    size += added;
    entries.push(entry);
    page.through = eventSeq;
  }
  if (!entries.length) return { exported: false as const, after, acknowledged: ack(db) };
  const bytes = Buffer.from(JSON.stringify(page)), hash = sha256(bytes);
  // User IDs never enter a filesystem path. The hash binds identity, range and content.
  const archivePath = join(directory, hash + ".worker-archive.json");
  writeArchive(archivePath, bytes);
  return { exported: true as const, archivePath, sha256: hash, after, through: page.through, count: entries.length };
}

export function retireJournalPage(path: string, workerId: string, archivePath: string, nowUtcMs = Date.now()) {
  return stopped(path, workerId, (db, journalId) => retireWorkerRaw(db, workerId, journalId, archivePath, nowUtcMs, nowUtcMs - weekMs, false));
}

function retireWorkerRaw(db: DatabaseSync, workerId: string, journalId: string, archivePath: string, nowUtcMs: number, cutoffUtcMs: number, bounded = true) {
  const bytes = readArchive(archivePath, true), hash = sha256(bytes);
  const page = JSON.parse(bytes.toString("utf8")) as ExportPage;
  if (page.format !== "stockfish-worker-archive-v1" || page.workerId !== workerId ||
      !Array.isArray(page.entries) || !page.entries.length || page.entries.length > 1000)
    throw Error("Invalid archive manifest");
  counter(page.after); counter(page.through);
  integer(nowUtcMs, weekMs, Number.MAX_SAFE_INTEGER, "archive clock");
  integer(page.cutoffUtcMs, 0, cutoffUtcMs, "archive cutoff");
  if (BigInt(page.through) !== BigInt(page.after) + BigInt(page.entries.length)) throw Error("Invalid archive range");
  if (journalId !== page.journalId) throw Error("HISTORY_GAP");
  const old = db.prepare("SELECT CAST(after AS TEXT) after,sha256 FROM spool_archives WHERE through=?").get(BigInt(page.through));
  if (old) {
    if (old.after !== page.after || old.sha256 !== hash) throw Error("Archive receipt conflict");
    return { retiredThrough: floor(db), duplicate: true };
  }
  if (floor(db) !== page.after || BigInt(ack(db)) < BigInt(page.through)) throw Error("Archive cursor or ACK conflict");
  const get = db.prepare("SELECT payload FROM events WHERE seq=?");
  for (const [i, entry] of page.entries.entries()) {
    if (entry.eventSeq !== (BigInt(page.after) + BigInt(i) + 1n).toString() || typeof entry.payload !== "string" ||
        get.get(BigInt(entry.eventSeq))?.payload !== entry.payload) throw Error("Archive evidence mismatch");
    const utcMs = JSON.parse(entry.payload).utcMs;
    if (!Number.isSafeInteger(utcMs) || utcMs > page.cutoffUtcMs) throw Error("Archive age mismatch");
  }
  syncDirectory(archivePath);
  // Keep finite accounting, command idempotency, desired state and pinned result rows.
  db.prepare(`DELETE FROM events WHERE seq>? AND seq<=?
    AND NOT EXISTS (SELECT 1 FROM local_results WHERE local_results.seq=events.seq)`)
    .run(bounded ? BigInt(page.after) : 0n, BigInt(page.through));
  db.prepare("UPDATE spool_retention SET retired=? WHERE singleton=1").run(BigInt(page.through));
  db.prepare("INSERT INTO spool_archives VALUES(?,?,?,?,?)").run(BigInt(page.through), BigInt(page.after), hash, archivePath, nowUtcMs);
  return { retiredThrough: page.through, duplicate: false };
}

export function retireWorkerRawCycle(db: DatabaseSync, workerId: string, journalId: string, directory: string,
                                     days: number, now: number) {
  const cutoffUtcMs = (Math.floor(now / 86_400_000) - days) * 86_400_000;
  if (cutoffUtcMs < 0) return 0;
  // Execute on the existing writer connection; no ACK or spool mutations can
  // interleave with this one page. The file survives a transaction failure.
  const page = exportWorkerRaw(db, workerId, journalId, directory, 128, cutoffUtcMs);
  if (!page.exported) return 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = retireWorkerRaw(db, workerId, journalId, page.archivePath, now, cutoffUtcMs);
    db.exec("COMMIT");
    return result.duplicate ? 0 : page.count;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back. */ }
    throw error;
  }
}
