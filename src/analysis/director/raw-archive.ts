import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, statSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { counter, digest, integer } from "../contracts.js";
import { lockShadowArchive } from "./archive-lock.js";

const format = "stockfish-central-raw-v1";
const day = 86_400_000;
const maxBytes = 2 * 1024 * 1024;
const pageSize = 128;
const suffix = ".central-raw.json";
type Key = [worker: string, journal: string, sequence: string];
type Observation = { key: Key; firstReceipt: number; fingerprint: string; payload: string };
type Page = { format: typeof format; deployment: string; cutoffUtcMs: number; entries: Observation[] };
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const select = "SELECT worker,journal,seq,receipt,fingerprint,payload FROM observations";
const compareKeys = (a: Key, b: Key) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])) ||
  Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])) || Buffer.compare(Buffer.from(a[2]), Buffer.from(b[2]));

function parseKey(value: unknown): Key {
  if (!Array.isArray(value) || value.length !== 3 || value.some(v => typeof v !== "string" || !v.length))
    throw Error("Invalid observation cursor");
  counter(value[2]);
  return value as Key;
}

function stopped<T>(path: string, deployment: string, action: (db: DatabaseSync) => T): T {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute director archive file");
  const lock = lockShadowArchive(path);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='shadow_owner' AND type='table'").get())
      throw Error("Unsupported director archive");
    if (db.prepare("SELECT deployment FROM shadow_owner WHERE singleton=1").get()?.deployment !== deployment)
      throw Error("WRONG_DEPLOYMENT");
    return action(db);
  } finally {
    try { db?.close(); } finally { lock.close(); }
  }
}

function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function readArchive(path: string, durable = false) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute central raw archive file");
  const fd = openSync(path, (durable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw Error("Archive must be a regular file");
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (!length || length > maxBytes) throw Error("Invalid archive size");
    if (durable) fsyncSync(fd);
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

function writeArchive(path: string, bytes: Buffer) {
  const temporary = join(dirname(path), "." + randomUUID() + ".central-raw.tmp");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    // Publish without replacing an existing archive. An interrupted write cannot leave
    // a partial file under the digest filename.
    try { linkSync(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!readArchive(path, true).equals(bytes)) throw Error("Archive verification failed");
  } finally { unlinkSync(temporary); }
  syncDirectory(path);
}

function cutoff(days: number, now: number) {
  integer(days, 1, 3650, "raw retention days");
  return integer(now, 0, Number.MAX_SAFE_INTEGER, "archive clock") - days * day;
}

function rawInfoEvent(payload: string): Record<string, unknown> | undefined {
  const event = JSON.parse(payload) as Record<string, unknown>;
  // Terminal bestmove/ponder lines and other lifecycle evidence stay inline.
  return event?.kind === "line" && typeof event.raw === "string" && event.raw.startsWith("info ")
    ? event : undefined;
}

// Bounded keyset sweep over the existing primary key. It may return a continuation
// without exporting a file when the scanned rows were recent or meaningful-only.
export function exportCentralRaw(path: string, deployment: string, directory: string, days = 30,
                                 after?: string, now = Date.now()) {
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) throw Error("Use an existing absolute archive directory");
  const cutoffUtcMs = cutoff(days, now);
  const cursor = after === undefined ? ["", "", ""] : parseKey(JSON.parse(after));
  return stopped(path, deployment, db => {
    const rows = db.prepare(`${select} WHERE (worker,journal,seq)>(?,?,?)
      ORDER BY worker,journal,seq LIMIT ?`).iterate(...cursor, pageSize);
    const page: Page = { format, deployment, cutoffUtcMs, entries: [] };
    let next: Key | undefined;
    let scanned = 0;
    let truncated = false;
    let size = Buffer.byteLength(JSON.stringify(page));
    for (const row of rows) {
      const key = parseKey([row.worker, row.journal, row.seq]);
      const firstReceipt = integer(Number(row.receipt), 0, Number.MAX_SAFE_INTEGER, "first receipt");
      const payload = String(row.payload);
      if (firstReceipt <= cutoffUtcMs && rawInfoEvent(payload)) {
        const entry = { key, firstReceipt, fingerprint: String(row.fingerprint), payload };
        const entrySize = Buffer.byteLength(JSON.stringify(entry)) + (page.entries.length ? 1 : 0);
        if (size + entrySize > maxBytes) {
          if (!page.entries.length) throw Error("Raw observation exceeds archive page size");
          truncated = true;
          break;
        }
        page.entries.push(entry);
        size += entrySize;
      }
      scanned++;
      next = key;
    }
    const continuation = (truncated || scanned === pageSize) ? JSON.stringify(next) : undefined;
    if (!page.entries.length) return { exported: false as const, scanned, continuation };
    const bytes = Buffer.from(JSON.stringify(page)), hash = sha256(bytes);
    const archivePath = join(directory, hash + suffix);
    writeArchive(archivePath, bytes);
    return { exported: true as const, archivePath, sha256: hash, count: page.entries.length, scanned, continuation };
  });
}

function readPage(archivePath: string, deployment: string, durable = false) {
  const bytes = readArchive(archivePath, durable), hash = sha256(bytes);
  if (basename(archivePath) !== hash + suffix) throw Error("Archive digest does not match its filename");
  const page = JSON.parse(bytes.toString("utf8")) as Page;
  if (page?.format !== format || page.deployment !== deployment || !Array.isArray(page.entries) ||
      !page.entries.length || page.entries.length > pageSize)
    throw Error("Invalid central raw archive manifest");
  return { page, hash };
}

function normalizedPayload(entry: Observation, receiptId: number) {
  const event = rawInfoEvent(entry.payload);
  if (!event || digest([event]) !== entry.fingerprint) throw Error("Archive observation fingerprint mismatch");
  delete event.raw;
  event.centralRawArchive = receiptId;
  return JSON.stringify(event);
}

function hasInventory(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='central_raw_archives' AND type='table'").get();
}

export function retireCentralRaw(path: string, deployment: string, archivePath: string, days = 30, now = Date.now()) {
  const { page, hash } = readPage(archivePath, deployment, true);
  integer(page.cutoffUtcMs, 0, cutoff(days, now), "archive cutoff");
  return stopped(path, deployment, db => {
    syncDirectory(archivePath);
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS central_raw_archives (
        id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, archive_path TEXT NOT NULL,
        cutoff INTEGER NOT NULL, retired INTEGER NOT NULL, entries INTEGER NOT NULL)`);
      const old = db.prepare("SELECT id FROM central_raw_archives WHERE sha256=?").get(hash);
      if (old) {
        db.exec("COMMIT");
        return { duplicate: true, sha256: hash, count: page.entries.length };
      }
      const { lastInsertRowid } = db.prepare(`INSERT INTO central_raw_archives(sha256,archive_path,cutoff,retired,entries)
        VALUES(?,?,?,?,?)`).run(hash, archivePath, page.cutoffUtcMs, now, page.entries.length);
      const find = db.prepare(`${select} WHERE worker=? AND journal=? AND seq=?`);
      const update = db.prepare("UPDATE observations SET payload=? WHERE worker=? AND journal=? AND seq=?");
      let previous: Key | undefined;
      for (const entry of page.entries) {
        const key = parseKey(entry.key);
        if (previous && compareKeys(previous, key) >= 0) throw Error("Archive identities are not in scan order");
        previous = key;
        integer(entry.firstReceipt, 0, page.cutoffUtcMs, "first receipt");
        const row = find.get(...key);
        if (!row || row.receipt !== entry.firstReceipt || row.fingerprint !== entry.fingerprint || row.payload !== entry.payload)
          throw Error("Archive evidence mismatch");
        update.run(normalizedPayload(entry, Number(lastInsertRowid)), ...key);
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }
    return { duplicate: false, sha256: hash, count: page.entries.length };
  });
}

export function centralRawInventory(path: string, deployment: string, after = 0) {
  integer(after, 0, Number.MAX_SAFE_INTEGER, "inventory cursor");
  return stopped(path, deployment, db => {
    if (!hasInventory(db))
      return { receipts: [] };
    const receipts = db.prepare(`SELECT id,sha256,archive_path AS archivePath,cutoff AS cutoffUtcMs,retired AS retiredUtcMs,entries
      FROM central_raw_archives WHERE id>? ORDER BY id LIMIT ?`).all(after, pageSize);
    return { receipts, continuation: receipts.length === pageSize ? receipts.at(-1)!.id : undefined };
  });
}

// Verify one retired receipt at its recorded path, or audit a backup copy
// against the same receipt without changing either the receipt or its observations.
export function verifyCentralRaw(path: string, deployment: string, id: number, copy?: string) {
  integer(id, 1, Number.MAX_SAFE_INTEGER, "archive receipt ID");
  return stopped(path, deployment, db => {
    const receipt = hasInventory(db) &&
      db.prepare("SELECT sha256,archive_path,cutoff,entries FROM central_raw_archives WHERE id=?").get(id);
    if (!receipt) throw Error("Unknown central raw archive receipt");
    const { page, hash } = readPage(copy ?? String(receipt.archive_path), deployment);
    if (hash !== receipt.sha256 || page.cutoffUtcMs !== receipt.cutoff || page.entries.length !== receipt.entries)
      throw Error("Archive receipt evidence mismatch");
    const find = db.prepare(`${select} WHERE worker=? AND journal=? AND seq=?`);
    for (const entry of page.entries) {
      const row = find.get(...parseKey(entry.key));
      if (!row || row.receipt !== entry.firstReceipt || row.fingerprint !== entry.fingerprint ||
          row.payload !== normalizedPayload(entry, id)) throw Error("Retired observation evidence mismatch");
    }
    return { id, sha256: hash, count: page.entries.length };
  });
}

export function compactCentralArchive(path: string, deployment: string) {
  return stopped(path, deployment, db => {
    const checkpoint = () => {
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) throw Error("Archive has active SQLite readers");
    };
    checkpoint();
    db.exec("VACUUM");
    checkpoint();
    return { mainBytes: statSync(path).size };
  });
}
