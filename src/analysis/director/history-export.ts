import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import { counter } from "../contracts.js";
import { withStoppedArchive } from "./archive-lock.js";
import { archivePageMaxBytes, writeArchive } from "./archive-page-file.js";

const format = "stockfish-central-history-v1";
const pageSize = 128;
type Row = Record<string, SQLOutputValue>;

const sections = {
  observations: {
    select: "worker,journal,seq,receipt,fingerprint,search,position_key,profile,payload",
    table: "observations",
    key: ["worker", "journal", "seq"],
    entry(row: Row) {
      const event = JSON.parse(String(row.payload));
      // Preserve terminal UCI lines. Normalized info is identical before and after raw retirement.
      if (event.kind === "line" && typeof event.raw === "string" && event.raw.startsWith("info ")) delete event.raw;
      delete event.centralRawArchive;
      return {
        firstReceipt: row.receipt, originalFingerprint: row.fingerprint, searchId: row.search,
        positionKey: row.position_key, analysisProfileId: row.profile, event,
      };
    },
  },
  gaps: {
    select: "worker,journal,cursor,reason,observed,details",
    table: "gaps",
    key: ["worker", "journal", "cursor", "reason"],
    entry: (row: Row) => ({ observedAt: row.observed, details: JSON.parse(String(row.details)) }),
  },
  cursors: {
    select: "worker,journal,cursor",
    table: "streams",
    key: ["worker", "journal"],
    entry: (row: Row) => ({ committedThrough: row.cursor }),
  },
};

function parseCursor(value: string, deployment: string, section: string, keyLength: number): string[] {
  if (Buffer.byteLength(value) > 8192) throw Error("Invalid history continuation");
  const cursor = JSON.parse(value);
  if (cursor?.format !== format || cursor.deployment !== deployment || cursor.section !== section ||
      !Array.isArray(cursor.key) || cursor.key.length !== keyLength ||
      cursor.key.some((part: unknown) => typeof part !== "string" || !part))
    throw Error("Invalid history continuation");
  if (section !== "cursors") counter(cursor.key[2]);
  return cursor.key;
}

export function exportCentralHistory(path: string, deployment: string, directory: string, section: string, after?: string) {
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) throw Error("Use an existing absolute archive directory");
  if (!Object.hasOwn(sections, section)) throw Error("Expected history section observations, gaps or cursors");
  const source = sections[section as keyof typeof sections];
  const cursor = after === undefined ? null : parseCursor(after, deployment, section, source.key.length);
  return withStoppedArchive(path, deployment, db => {
    const columns = source.key.join(",");
    const where = cursor ? `WHERE (${columns}) > (${cursor.map(() => "?").join(",")})` : "";
    const rows = db.prepare(`SELECT ${source.select} FROM ${source.table} ${where}
      ORDER BY ${columns} LIMIT ?`).iterate(...(cursor ?? []), pageSize + 1);
    const entries: object[] = [];
    const page = { format, deployment, section, after: cursor, entries };
    let size = Buffer.byteLength(JSON.stringify(page));
    let key: string[] | undefined;
    let hasMore = false;
    for (const row of rows) {
      if (entries.length === pageSize) {
        hasMore = true;
        break;
      }
      const rowKey = source.key.map(column => String(row[column]));
      const entry = { key: rowKey, ...source.entry(row) };
      const entrySize = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
      if (size + entrySize > archivePageMaxBytes) {
        if (!entries.length) throw Error("Normalized history row exceeds archive page size");
        hasMore = true;
        break;
      }
      entries.push(entry);
      size += entrySize;
      key = rowKey;
    }
    if (!entries.length) return { exported: false as const };
    const bytes = Buffer.from(JSON.stringify(page));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const archivePath = join(directory, sha256 + ".central-history.json");
    writeArchive(archivePath, bytes);
    const continuation = hasMore ? JSON.stringify({ format, deployment, section, key }) : undefined;
    return { exported: true as const, archivePath, sha256, count: entries.length, continuation };
  }, { readOnly: true });
}
