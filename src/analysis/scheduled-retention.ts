import { lstatSync, statfsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { integer } from "./contracts.js";
import { object } from "./wire.js";

export interface RawRetention {
  enabled: true;
  directory: string;
  days: number;
  intervalMs: number;
  minimumFreeMiB: number;
}

export function rawRetention(value: unknown, defaultDays: number, minimumDays = 1): RawRetention | undefined {
  if (value === undefined) return;
  const input = object(value, ["enabled", "directory", "days", "intervalMs", "minimumFreeMiB"]);
  if (input.enabled !== true || typeof input.directory !== "string" || !isAbsolute(input.directory))
    throw Error("Raw retention requires explicit enablement and an absolute archive directory");
  if (["days", "intervalMs", "minimumFreeMiB"].some(key => input[key] !== undefined && typeof input[key] !== "number"))
    throw Error("Invalid raw retention settings");
  return { enabled: true, directory: input.directory,
    days: integer(Number(input.days ?? defaultDays), minimumDays, 3650, "raw retention days"),
    intervalMs: integer(Number(input.intervalMs ?? 60_000), 1000, 86_400_000, "retention interval"),
    minimumFreeMiB: integer(Number(input.minimumFreeMiB ?? 64), 8, 1024 * 1024, "retention free space") };
}

export function reusableBytes(db: DatabaseSync) {
  return Number(db.prepare("PRAGMA freelist_count").get()!.freelist_count) *
    Number(db.prepare("PRAGMA page_size").get()!.page_size);
}

export function runRetention(config: RawRetention, database: string, work: () => number, now = Date.now(),
                             free = (path: string) => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; }) {
  try {
    if (!lstatSync(config.directory).isDirectory()) throw Error("Invalid archive directory");
    const threshold = config.minimumFreeMiB * 1024 * 1024;
    if (free(config.directory) < threshold || free(database) < threshold)
      return { state: "disk-pressure" as const, at: now, retired: 0 };
    return { state: "ok" as const, at: now, retired: work() };
  } catch {
    // Archive failure is diagnostic. The ordinary writer pressure/failure gates
    // continue to own search inhibition and recording gaps.
    return { state: "failed" as const, at: now, retired: 0 };
  }
}

export type RetentionStatus = ReturnType<typeof runRetention>;
