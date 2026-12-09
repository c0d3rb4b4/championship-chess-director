import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { counter, integer } from "./contracts.js";

const weekMs = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 2 * 1024 * 1024;
type Entry = { eventSeq: string; payload: string };
interface ExportPage {
  format: "stockfish-worker-archive-v1";
  workerId: string; journalId: string; after: string; through: string;
  cutoffUtcMs: number; entries: Entry[];
}
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function syncArchive(path: string) {
  const fd = openSync(path, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  // Windows does not allow opening a directory this way. Host power-loss/backup
  // qualification remains a commissioning requirement there.
  if (process.platform !== "win32") {
    const directory = openSync(dirname(path), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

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
  return stopped(path, workerId, (db, journalId) => {
    const after = floor(db), entries: Entry[] = [];
    const page: ExportPage = { format: "stockfish-worker-archive-v1", workerId, journalId,
      after, through: after, cutoffUtcMs: nowUtcMs - weekMs, entries };
    for (const row of db.prepare(`SELECT CAST(seq AS TEXT) seq,payload FROM events
        WHERE events.seq>? AND events.seq<=? ORDER BY events.seq LIMIT ?`).iterate(BigInt(after), BigInt(ack(db)), limit)) {
      const eventSeq = String(row.seq), payload = String(row.payload);
      if (BigInt(eventSeq) !== BigInt(after) + BigInt(entries.length) + 1n) throw Error("HISTORY_GAP");
      const utcMs = JSON.parse(payload).utcMs;
      // A recent or unclassifiable row stops the prefix; never leap over it.
      if (!Number.isSafeInteger(utcMs) || utcMs > page.cutoffUtcMs) break;
      entries.push({ eventSeq, payload });
      const previous = page.through;
      page.through = eventSeq;
      if (Buffer.byteLength(JSON.stringify(page)) > maxBytes) { entries.pop(); page.through = previous; break; }
    }
    if (!entries.length) return { exported: false as const, after, acknowledged: ack(db) };
    const bytes = Buffer.from(JSON.stringify(page)), hash = sha256(bytes);
    // User IDs never enter a filesystem path. The hash binds identity, range and content.
    const archivePath = join(directory, hash + ".worker-archive.json");
    let fd: number | undefined;
    try {
      try { fd = openSync(archivePath, "wx", 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (fd !== undefined) { writeFileSync(fd, bytes); fsyncSync(fd); }
    } finally { if (fd !== undefined) closeSync(fd); }
    if (!lstatSync(archivePath).isFile() || !readFileSync(archivePath).equals(bytes)) throw Error("Archive verification failed");
    syncArchive(archivePath);
    return { exported: true as const, archivePath, sha256: hash, after, through: page.through, count: entries.length };
  });
}

export function retireJournalPage(path: string, workerId: string, archivePath: string, nowUtcMs = Date.now()) {
  if (!isAbsolute(archivePath) || !lstatSync(archivePath).isFile() || lstatSync(archivePath).size > maxBytes)
    throw Error("Use a bounded regular archive file");
  const bytes = readFileSync(archivePath), hash = sha256(bytes);
  const page = JSON.parse(bytes.toString("utf8")) as ExportPage;
  if (page.format !== "stockfish-worker-archive-v1" || page.workerId !== workerId ||
      !Array.isArray(page.entries) || !page.entries.length || page.entries.length > 1000)
    throw Error("Invalid archive manifest");
  counter(page.after); counter(page.through);
  integer(nowUtcMs, weekMs, Number.MAX_SAFE_INTEGER, "archive clock");
  integer(page.cutoffUtcMs, 0, nowUtcMs - weekMs, "archive cutoff");
  if (BigInt(page.through) !== BigInt(page.after) + BigInt(page.entries.length)) throw Error("Invalid archive range");
  return stopped(path, workerId, (db, journalId) => {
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
    syncArchive(archivePath);
    // Keep finite accounting, command idempotency, desired state and pinned result rows.
    db.prepare(`DELETE FROM events WHERE seq<=?
      AND seq NOT IN (SELECT seq FROM local_results)`).run(BigInt(page.through));
    db.prepare("UPDATE spool_retention SET retired=? WHERE singleton=1").run(BigInt(page.through));
    db.prepare("INSERT INTO spool_archives VALUES(?,?,?,?,?)").run(BigInt(page.through), BigInt(page.after), hash, archivePath, nowUtcMs);
    return { retiredThrough: page.through, duplicate: false };
  });
}
