import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

function read(path: string, workerId: string) {
  if (!isAbsolute(path)) throw Error("Use an absolute maintenance state path");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 2048 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
    throw Error("Invalid private maintenance state");
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (value?.version !== 1 || value.workerId !== workerId || typeof value.enabled !== "boolean" ||
      (value.paused !== undefined && typeof value.paused !== "boolean") ||
      typeof value.generation !== "string" || !/^[0-9a-f]{32}$/.test(value.generation))
    throw Error("Unsupported maintenance state");
  return value as { enabled: boolean; paused?: boolean; generation: string };
}

export function maintenanceMode(path: string, workerId: string) {
  try {
    const state = read(path, workerId);
    return state.enabled ? state.paused ? "paused" : "running" : "inhibited";
  } catch { return "inhibited"; }
}

// Only the node-local manager writes this private permit after inspecting the
// stopped launchd job and installed executable identities. Consume under the
// journal owner lock so a crash cannot reuse old absence evidence.
export function consumeOrphanProof(path: string, workerId: string) {
  const state = read(path, workerId);
  if (!state.enabled) throw Error("MAINTENANCE_INHIBITED");
  const permitPath = path + ".reconciled";
  try {
    const permit = read(permitPath, workerId);
    if (!permit.enabled || permit.generation !== state.generation) throw Error("ORPHAN_PROOF_CONFLICT");
    unlinkSync(permitPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function markMaintenanceReady(path: string, statePath: string, workerId: string, release: string, workerBootId: string, journalId: string) {
  if (dirname(path) !== dirname(statePath) || path === statePath || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(release))
    throw Error("Invalid maintenance readiness target");
  const state = read(statePath, workerId);
  if (!state.enabled) return;
  const temporary = path + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({version: 1, protocol: 1, workerId, workerBootId, journalId, release, generation: state.generation}));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
