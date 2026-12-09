import { digest, integer, position, profileId, type Installation, type Search } from "./contracts.js";
import type { Guard, Identity } from "./control.js";

export function object(value: unknown, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error("INVALID_FIELDS");
  return value as Record<string, unknown>;
}
export function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value)) throw Error("INVALID_ID");
  return value;
}
export const identityFields = ["protocolVersion", "coordinatorId", "incarnationId", "journalId"];
export const guardFields = [...identityFields, "fence", "leaseId"];
export function identity(body: Record<string, unknown>, authorizedCoordinator: string): Identity {
  if (body.protocolVersion !== 1) throw Error("UNSUPPORTED_VERSION");
  if (body.coordinatorId !== authorizedCoordinator) throw Error("FORBIDDEN");
  return { coordinatorId: authorizedCoordinator, incarnationId: id(body.incarnationId), journalId: id(body.journalId) };
}
export function guard(body: Record<string, unknown>, coordinator: string): Guard {
  return { ...identity(body, coordinator), leaseId: id(body.leaseId), fence: id(body.fence) };
}

export function deepAssignment(value: unknown, node: Installation) {
  const base = ["revision", "role", "state"];
  const desired = object(value, [...base, "gameIdentity", "selectionEpoch", "mainlineRevision", "authorityRootId",
    "position", "analysisProfileId", "options", "limit"]);
  const revision = id(desired.revision);
  if (node.role !== "deep" || desired.role !== "deep") throw Error("UNSUPPORTED_SLOT");
  if (desired.state === "paused" || desired.state === "idle") {
    object(desired, base);
    const state: "paused" | "idle" = desired.state;
    return { revision, desired: { revision, role: "deep", state }, search: state };
  }
  if (desired.state !== "running") throw Error("INVALID_STATE");
  const opts = object(desired.options, ["threads", "hashMiB", "multiPv"]);
  const limit = object(desired.limit, ["kind"]);
  const budget = { kind: "infinite" } as const;
  const profile = profileId(node, 1, budget);
  if (opts.threads !== node.threads || opts.hashMiB !== node.hashMiB || opts.multiPv !== 1 ||
      limit.kind !== "infinite" || desired.analysisProfileId !== profile) throw Error("UNSUPPORTED_PROFILE");
  const p = object(desired.position, ["variant", "history", "startFen", "movesUci", "fen", "positionKey"]);
  if (p.variant !== "standard" || (p.history !== "full" && p.history !== "from-fen") ||
      typeof p.startFen !== "string" || !Array.isArray(p.movesUci) || typeof p.fen !== "string") throw Error("INVALID_HISTORY");
  const root = position({ variant: p.variant, history: p.history, startFen: p.startFen, movesUci: p.movesUci },
    { fen: p.fen, positionKey: id(p.positionKey) });
  if (root.terminal) throw Error("TERMINAL_ROOT");
  const gameIdentity = id(desired.gameIdentity);
  const selectionEpoch = integer(desired.selectionEpoch as number, 0, Number.MAX_SAFE_INTEGER, "selectionEpoch");
  const mainlineRevision = integer(desired.mainlineRevision as number, 0, Number.MAX_SAFE_INTEGER, "mainlineRevision");
  const authorityRootId = integer(desired.authorityRootId as number, 1, Number.MAX_SAFE_INTEGER, "authorityRootId");
  const binding = digest([gameIdentity, selectionEpoch, mainlineRevision]);
  const search: Search = { jobId: "deep", binding, position: root, multiPv: 1, budget, remaining: budget };
  return { revision, desired: { revision, role: "deep", state: "running", gameIdentity, selectionEpoch, mainlineRevision,
    authorityRootId, analysisProfileId: profile, options: { threads: node.threads, hashMiB: node.hashMiB, multiPv: 1 },
    limit: budget, position: { variant: root.variant, history: root.history, startFen: root.startFen,
      movesUci: root.movesUci, fen: root.fen, positionKey: root.positionKey } }, search };
}
