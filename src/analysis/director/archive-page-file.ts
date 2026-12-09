import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const archivePageMaxBytes = 2 * 1024 * 1024;

export function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export function readArchive(path: string, durable = false) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute archive page file");
  const fd = openSync(path, (durable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw Error("Archive must be a regular file");
    const bytes = Buffer.allocUnsafe(archivePageMaxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (!length || length > archivePageMaxBytes) throw Error("Invalid archive size");
    if (durable) fsyncSync(fd);
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

export function writeArchive(path: string, bytes: Buffer) {
  const temporary = join(dirname(path), "." + randomUUID() + ".archive.tmp");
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
