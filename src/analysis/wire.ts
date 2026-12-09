import { counter, searchLimit, type Limit, digest, integer, position, profileId, type Installation, type Search } from "./contracts.js";
import { LocalQueue, jobId, schedulingV1, type Demand, type QueueMode } from "./local-queue.js";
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
  const root = wirePosition(desired.position);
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

function wirePosition(value: unknown) {
  const p = object(value, ["variant", "history", "startFen", "movesUci", "fen", "positionKey"]);
  if (p.variant !== "standard" || (p.history !== "full" && p.history !== "from-fen") ||
      typeof p.startFen !== "string" || !Array.isArray(p.movesUci) || typeof p.fen !== "string") throw Error("INVALID_HISTORY");
  const root = position({ variant: p.variant, history: p.history, startFen: p.startFen, movesUci: p.movesUci },
    { fen: p.fen, positionKey: id(p.positionKey) });
  if (root.terminal) throw Error("TERMINAL_ROOT");
  return root;
}

// The profile and policy are registered by this installation. The request cannot set engine options.
// Expiry is expressed on the named worker boot's monotonic clock (reported by /status).
export function localDemandSet(value: unknown, node: Installation, bootId: string) {
  const d = object(value, ["demandSetRevision", "state", "workerBootId", "resourceProfileId", "schedulingPolicy", "demands"]);
  if (node.role !== "local") throw Error("UNSUPPORTED_SLOT");
  if (d.workerBootId !== bootId) throw Error("STALE_BOOT");
  if (d.resourceProfileId !== profileId(node, 1, {kind: "infinite"}) || d.schedulingPolicy !== "v1") throw Error("UNSUPPORTED_PROFILE");
  if (!Array.isArray(d.demands) || d.demands.length > schedulingV1.maxDemands) throw Error("RESOURCE_LIMIT");
  const state = d.state as QueueMode, revision = counter(d.demandSetRevision as string);
  const demands: Demand[] = [];
  const records = d.demands.map(item => {
    const v = object(item, ["id", "position", "purpose", "priority", "multiPv", "budget", "batchId", "expiresAt",
      "gameIdentity", "selectionEpoch", "mainlineRevision", "authorityRootId", "sceneId"]);
    const root = wirePosition(v.position);
    const gameIdentity = id(v.gameIdentity);
    const selectionEpoch = integer(v.selectionEpoch as number, 0, Number.MAX_SAFE_INTEGER, "selectionEpoch");
    const mainlineRevision = integer(v.mainlineRevision as number, 0, Number.MAX_SAFE_INTEGER, "mainlineRevision");
    const authorityRootId = integer(v.authorityRootId as number, 1, Number.MAX_SAFE_INTEGER, "authorityRootId");
    const limit = object(v.budget, ["kind", "maxNodes", "maxTimeMs"]);
    if (limit.kind === "infinite") object(limit, ["kind"]);
    const demand: Demand = { id: id(v.id), purpose: v.purpose as Demand["purpose"], priority: v.priority as Demand["priority"],
      binding: digest([gameIdentity, selectionEpoch, mainlineRevision]), position: root, multiPv: v.multiPv as number,
      budget: searchLimit(limit as Limit), ...(v.batchId !== undefined && {batchId: id(v.batchId)}),
      ...(v.expiresAt !== undefined && {expiresAt: integer(v.expiresAt as number, 0, Number.MAX_SAFE_INTEGER, "expiresAt")}) };
    const sceneId = v.sceneId === undefined ? undefined : id(v.sceneId);
    if (["variation", "candidate", "replay"].includes(demand.purpose) && !sceneId) throw Error("INVALID_BINDING");
    demands.push(demand);
    const { turn, legalMoves, terminal, ...position } = root;
    return { ...demand, position, jobId: jobId(node, demand), gameIdentity, selectionEpoch, mainlineRevision, authorityRootId, sceneId };
  });
  // Validate the whole replacement before CAS; an invalid final row cannot partially remove old demands.
  new LocalQueue(node).replace(demands, state, 0);
  return { revision, demands, desired: { demandSetRevision: revision, state, workerBootId: bootId,
    schedulingPolicy: "v1", resourceProfileId: d.resourceProfileId, demands: records } };
}
