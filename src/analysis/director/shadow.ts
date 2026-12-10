import { randomUUID } from "node:crypto";
import { Chess, DEFAULT_POSITION } from "chess.js";
import { installation, position, digest, counter, profileId } from "../contracts.js";
import { id } from "../wire.js";
import { ShadowArchive } from "./archive.js";
import { WorkerClient, reconcileRecording, tlsOptions, type ShadowConfig } from "./worker-client.js";

export type RawTarget =
  | "paused"
  | "idle"
  | {
      identity: string;
      epoch: number;
      revision: number;
      root: number;
      eligible: number;
      delayMs: number;
      startFen: string;
      moves: string[];
      fen: string;
    };
export function validatedTarget(t: RawTarget) {
  if (typeof t === "string") return t;
  // This conversion runs outside the director event loop. The worker independently replays the result.
  const board = new Chess(t.startFen);
  if (t.moves.length > 4096) throw Error("INVALID_HISTORY");
  const movesUci = t.moves.map((move) => board.move(move).lan);
  const p = position({
    variant: "standard",
    history: t.startFen === DEFAULT_POSITION ? "full" : "from-fen",
    startFen: t.startFen,
    movesUci,
  });
  if (p.fen !== t.fen) throw Error("INVALID_HISTORY");
  if (p.terminal) return "idle" as const;
  const { legalMoves, turn, terminal, ...wire } = p;
  return {
    binding: {
      gameIdentity: digest([t.identity]),
      selectionEpoch: t.epoch,
      mainlineRevision: t.revision,
      authorityRootId: t.root,
      positionKey: p.positionKey,
      authorityEligibleAt: t.eligible,
      delayMs: t.delayMs,
    },
    position: wire,
  };
}
import type { ShadowStatus } from "../../shared/analysis-shadow.js";
type Report = (status: ShadowStatus) => void;
const permanent = new Set([
  "WORKER_IDENTITY",
  "UNSUPPORTED_PROFILE",
  "HISTORY_GAP",
  "EVENT_CONFLICT",
  "INVALID_EVENT",
  "WRONG_DEPLOYMENT",
  "AUTHORITY_BINDING_CONFLICT",
  "RECORDING_FAILED",
  "ARCHIVE_PRESSURE",
  "Invalid counter",
]);
export class ShadowCoordinator {
  private target?: ReturnType<typeof validatedTarget>;
  get liveBinding() { return typeof this.target==="object" ? this.target.binding : undefined; }
  private version = 0;
  private wake?: () => void;
  private readonly stop = new AbortController();
  private readonly clients: WorkerClient[];
  private readonly owner = randomUUID();
  private closing?: Promise<void>;
  private readonly finished: Promise<void>;
  private guard?: {
    protocolVersion: number;
    journalId: string;
    coordinatorId: string;
    incarnationId: string;
    leaseId: string;
    fence: string;
  };
  private connection?: WorkerClient;
  private leasedBoot?: string;
  constructor(
    private readonly config: ShadowConfig,
    private readonly archive: ShadowArchive,
    private readonly report: Report,
  ) {
    const tls = tlsOptions(config);
    this.clients = config.endpoints.map((url) => new WorkerClient(url, tls));
    this.finished = this.run();
  }
  set(raw: RawTarget) {
    try {
      const next = validatedTarget(raw);
      if (typeof next !== "string" && typeof raw !== "string") this.archive.bind(next.binding,digest([raw.startFen,raw.moves,raw.fen]));
      this.target = next;
    } catch {
      this.target = "paused";
      this.report({ state: "blocked", reason: "INVALID_AUTHORITY" });
    }
    this.version++;
    this.wake?.();
  }
  private wait(ms: number, signal: AbortSignal, interruptible = true) {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = undefined;
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (interruptible) this.wake = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }
  private async session(client: WorkerClient, path: number, signal: AbortSignal) {
    const get = (route: string) => client.json(route, "GET", undefined, signal);
    const [cap, status] = await Promise.all([get("/v1/capabilities"), get("/v1/status")]);
    const c = this.config;
    if (
      [cap, status].some((v) => v.protocolVersion !== 1 || v.workerId !== c.workerId || v.journalId !== c.journalId) ||
      cap.workerBootId !== status.workerBootId ||
      cap.role !== "deep"
    )
      throw Error("WORKER_IDENTITY");
    const node = installation(cap.profile);
    const limit = { kind: "infinite" } as const;
    if (
      node.role !== "deep" ||
      cap.analysisProfileId !== c.analysisProfileId ||
      profileId(node, 1, limit) !== c.analysisProfileId
    )
      throw Error("UNSUPPORTED_PROFILE");
    if (status.maintenanceInhibited === true) throw Error("MAINTENANCE_INHIBITED");
    if (status.recording?.recording !== "ready") throw Error("RECORDING_FAILED");
    if (this.archive.pressured()) throw Error("ARCHIVE_PRESSURE");
    await reconcileRecording(client,this.archive,c,status,cap.generationRepair === 1,signal);
    const identity = {
      protocolVersion: 1,
      coordinatorId: c.coordinatorId,
      incarnationId: this.owner,
      journalId: c.journalId,
    };
    const lease = await client.json("/v1/leases", "POST", identity, signal);
    const guard = { ...identity, leaseId: id(lease.leaseId), fence: counter(lease.fence) };
    if (
      lease.workerId !== c.workerId ||
      lease.journalId !== c.journalId ||
      lease.workerBootId !== cap.workerBootId ||
      lease.incarnationId !== this.owner ||
      lease.coordinatorId !== c.coordinatorId
    )
      throw Error("WORKER_IDENTITY");
    this.guard = guard;
    this.leasedBoot = cap.workerBootId;
    this.connection = client;
    let revision = counter(lease.revision),
      applied = -1,
      ack = counter(status.acknowledged);
    let telemetry = status,
      sampleTime = Date.now(),
      refreshAt = performance.now() + 2000;
    let renewAt = performance.now() + 4500;
    const child = new AbortController(),
      live = AbortSignal.any([signal, child.signal]);
    const stream = client.tail(c.workerId, c.journalId, this.archive.cursor(c.workerId, c.journalId), live, (rows) => {
      this.archive.ingest(c.workerId, c.journalId, rows);
    });
    const control = (async () => {
      while (!live.aborted) {
        const target = this.target,
          version = this.version;
        if (performance.now() >= renewAt) {
          await client.json("/v1/leases/" + guard.leaseId + "/renew", "POST", guard, live);
          renewAt = performance.now() + 4500;
        }
        if (target !== undefined && version !== applied) {
          const next = (BigInt(revision) + 1n).toString();
          const desired =
            typeof target === "string"
              ? { role: "deep", state: target, revision: next }
              : {
                  role: "deep",
                  state: "running",
                  revision: next,
                  gameIdentity: target.binding.gameIdentity,
                  selectionEpoch: target.binding.selectionEpoch,
                  mainlineRevision: target.binding.mainlineRevision,
                  authorityRootId: target.binding.authorityRootId,
                  position: target.position,
                  analysisProfileId: c.analysisProfileId,
                  options: { threads: node.threads, hashMiB: node.hashMiB, multiPv: 1 },
                  limit,
                };
          const reply = await client.json(
            "/v1/slots/deep/assignment",
            "PUT",
            { ...guard, expectedRevision: revision, commandId: randomUUID(), desired },
            live,
          );
          if (reply.acceptedRevision !== next) throw Error("WORKER_IDENTITY");
          revision = next;
          applied = version;
        }
        if (performance.now() >= refreshAt) {
          telemetry = await client.json("/v1/status", "GET", undefined, live);
          if (telemetry.workerBootId !== cap.workerBootId) throw Error("WORKER_REBOOTED");
          if (telemetry.maintenanceInhibited === true) throw Error("MAINTENANCE_INHIBITED");
          if (telemetry.recording?.recording !== "ready" || telemetry.inhibited) throw Error("RECORDING_FAILED");
          refreshAt = performance.now() + 2000;
          sampleTime = Date.now();
        }
        const cursor = this.archive.cursor(c.workerId, c.journalId);
        if (cursor !== ack) {
          await client.json("/v1/acks", "POST", { ...guard, through: cursor }, live);
          ack = cursor;
        }
        this.report({
          state: target === undefined ? "awaiting-authority" : "recording",
          path,
          cursor,
          engine: {
            phase: telemetry.actual.phase,
            depth: telemetry.actual.progress?.depth,
            nodes: telemetry.actual.progress?.nodes,
            threads: node.threads,
            hashMiB: node.hashMiB,
            sampledAt: sampleTime,
          },
        });
        // New roots interrupt the wait. Requests already in flight are bounded and fenced by revision.
        if (version === this.version) await this.wait(500, live);
      }
    })();
    try {
      await Promise.race([stream, control]);
    } finally {
      child.abort();
      await Promise.allSettled([stream, control]);
    }
  }
  private async run() {
    const signal = this.stop.signal;
    let index = 0,
      failures = 0;
    while (!signal.aborted) {
      try {
        this.report({ state: "connecting", path: index });
        await this.session(this.clients[index], index, signal);
      } catch (error) {
        if (signal.aborted) break;
        const message = (error as Error).message;
        if (permanent.has(message)) {
          this.report({ state: "blocked", reason: message, path: index });
          try {
            this.archive.gap(this.config.workerId, this.config.journalId, message, { path: index });
            if (message === "HISTORY_GAP" || message === "EVENT_CONFLICT") {
              // Snapshot actual state for diagnosis. This never advances the cursor across the hole.
              const snap = await this.clients[index].json("/v1/status", "GET", undefined, AbortSignal.timeout(1200));
              if (snap.workerId === this.config.workerId && snap.journalId === this.config.journalId)
                this.archive.gap(snap.workerId, snap.journalId, "worker-resnapshot", {
                  boot: snap.workerBootId, fence: snap.fence, revision: snap.revision, actual: snap.actual,
                  first: snap.recording?.first, last: snap.recording?.last, acknowledged: snap.acknowledged,
                });
            }
          } catch {
            /* disk failure already visible */
          }
          await this.release();
          break;
        }
        this.report({ state: "backoff", path: index, reason: ["LEASE_BUSY", "MAINTENANCE_INHIBITED"].includes(message) ? message : "CONNECTION_LOST" });
        index = (index + 1) % this.clients.length;
        await this.wait(
          Math.min(15000, 1000 * 2 ** Math.min(failures++, 4)) * (0.85 + Math.random() * 0.15),
          signal,
          false,
        );
      }
    }
  }
  private async release() {
    const guard = this.guard, client = this.connection;
    if (guard && client) {
      const signal = AbortSignal.timeout(1200);
      try {
        const health = await client.json("/v1/health", "GET", undefined, signal);
        if (health.workerId === this.config.workerId && health.journalId === guard.journalId &&
            health.workerBootId === this.leasedBoot && health.protocolVersion === 1)
          await client.json("/v1/leases/" + guard.leaseId, "DELETE", guard, signal);
      } catch { /* A disappeared path falls back to lease expiry and bounded grace. */ }
    }
    this.guard = undefined;
  }
  close() {
    return (this.closing ??= (async () => {
      this.stop.abort();
      await this.finished;
      // Grace is the fallback when a path has disappeared. No stop or release without this fence.
      await this.release();
    })());
  }
}
