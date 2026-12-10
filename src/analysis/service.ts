import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { approvedEngine, NativeEngine } from "./engine.js";
import { counter, installation, integer, profileId, type Installation, type Search } from "./contracts.js";
import type { ControlStatus, Mutation } from "./control.js";
import { DurableLocalSlot } from "./durable-slot.js";
import { rawRetention, type RawRetention } from "./scheduled-retention.js";
import { maintenanceMode, markMaintenanceReady } from "./maintenance-state.js";
import { WorkerJournal } from "./journal.js";
import { localDemandSet, deepAssignment, guard, guardFields, id, identity, identityFields, object } from "./wire.js";

export interface Principal { sha256: string; role: "diagnostic" | "coordinator"; coordinatorId?: string }
export interface WorkerConfig {
  workerId: string; node: Installation; binary: string; journal: string; addresses: string[]; port: number;
  localQueueEnabled?: boolean;
  maintenanceState?: string;
  maintenanceReady?: string;
  maintenanceRelease?: string;
  cert: string; key: string; ca: string; quotaMiB?: number; rawRetention?: RawRetention; principals: Principal[];
}

async function body(req: IncomingMessage) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const data of req) {
    bytes += data.length;
    if (bytes > 256 * 1024) throw Error("BODY_TOO_LARGE");
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
function json(res: ServerResponse, code: number, value: object) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
}

export async function startWorkerService(config: WorkerConfig) {
  id(config.workerId);
  const node = installation(config.node);
  if (config.maintenanceState !== undefined && maintenanceMode(config.maintenanceState, config.workerId) === "inhibited")
    throw Error("MAINTENANCE_INHIBITED");
  const retention = rawRetention(config.rawRetention, 7, 7);
  if (node.role === "local" && config.localQueueEnabled !== true) throw Error("Local execution disabled by installation");
  integer(config.port, 0, 65535, "port");
  if (!Array.isArray(config.addresses) || !config.addresses.length || config.addresses.length > 8 ||
      new Set(config.addresses).size !== config.addresses.length ||
      config.addresses.some(addr => !isIP(addr) || addr === "0.0.0.0" || /^[:0]+$/.test(addr))) throw Error("Invalid explicit listener addresses");
  for (const path of [config.cert, config.key, config.ca, config.journal]) if (!isAbsolute(path)) throw Error("Use absolute installation paths");
  const principals = new Map<string, Principal>();
  for (const p of config.principals) {
    if (!/^[0-9a-f]{64}$/.test(p.sha256) || principals.has(p.sha256) ||
        !["diagnostic", "coordinator"].includes(p.role)) throw Error("Invalid client principal");
    if (p.role === "coordinator") id(p.coordinatorId);
    principals.set(p.sha256, p);
  }
  const [cert, key, ca, launch] = await Promise.all([readFile(config.cert), readFile(config.key), readFile(config.ca),
    approvedEngine(config.binary, node)]);
  createSecureContext({ cert, key, ca });
  let engine: NativeEngine | undefined, local: DurableLocalSlot | undefined, inhibited = false, closing = false;
  const journal = await WorkerJournal.open(config.journal, config.workerId, () => {
    inhibited = true;
    if (!closing) { local?.inhibit(); engine?.request("paused"); }
  }, config.quotaMiB, undefined, retention, config.maintenanceState);
  journal.record({ kind: "installation", workerId: config.workerId, profile: node, architecture: process.arch,
    platform: process.platform, network: "embedded", tablebases: "off",
    analysisProfileId: profileId(node, 1, { kind: "infinite" }) });
  await journal.drain().catch(async error => { await journal.close().catch(() => {}); throw error; });
  const bound = new Map<string, string>();
  let control = await journal.control();
  let origin: { assignmentRevision: string; fence: string } | undefined;
  // Capture once per go; a clock-only rebind or a new fence does not rewrite older evidence.
  let activeOrigin: typeof origin;
  let latestDeep: Search | "idle" | "paused" | undefined;
  let resumeDeep: Search | "idle" | "paused" | undefined;
  local = node.role === "local" ? new DurableLocalSlot(node, launch, journal, () => control) : undefined;
  engine = local?.actor ?? new NativeEngine(node, launch, event => {
    if (event.kind === "start") activeOrigin = origin;
    journal.record({ ...event, ...activeOrigin });
    if (event.kind === "end") activeOrigin = undefined;
  });
  const actor = engine;
  let awake: ChildProcess | undefined;
  let awakeRetryAt = 0;
  function keepAwake(computing: boolean) {
    if (process.platform !== "darwin" || !config.maintenanceState) return;
    if (!computing) {
      const previous = awake;
      awake = undefined;
      previous?.kill();
    } else if (!awake && performance.now() >= awakeRetryAt) {
      const assertion = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], {stdio: "ignore"});
      awake = assertion;
      const ended = () => {
        if (awake === assertion) {
          awake = undefined;
          awakeRetryAt = performance.now() + 15_000;
        }
      };
      assertion.once("error", ended);
      assertion.once("exit", ended);
    }
  }
  let maintenanceInhibited = false;
  let maintenancePaused = !!config.maintenanceState && maintenanceMode(config.maintenanceState, config.workerId) === "paused";
  if (maintenancePaused) local?.setMaintenancePaused(true);
  const timer = setInterval(() => {
    const mode = config.maintenanceState ? maintenanceMode(config.maintenanceState, config.workerId) : "running";
    if (!maintenanceInhibited && mode === "inhibited") {
      maintenanceInhibited = true;
      local?.inhibit();
      if (!local) actor.request("idle");
    }
    if (!maintenanceInhibited && maintenancePaused !== (mode === "paused")) {
      maintenancePaused = mode === "paused";
      if (local) local.setMaintenancePaused(maintenancePaused);
      else if (maintenancePaused) {
        resumeDeep = latestDeep;
        actor.request("paused");
      }
    }
    if (!local && !maintenancePaused && !maintenanceInhibited && resumeDeep && origin &&
        control.confirmed && control.lease?.fence === origin.fence && performance.now() < control.lease.expiresAt) {
      actor.request(resumeDeep);
      resumeDeep = undefined;
    }
    keepAwake(!maintenanceInhibited && !maintenancePaused && actor.status.phase === "searching");
    if (!local && !maintenanceInhibited && control.graceEndsAt !== undefined && performance.now() >= control.graceEndsAt) actor.request("paused");
  }, 100);
  timer.unref();
  const readers = new Set<ServerResponse>();
  async function events(res: ServerResponse, journalId: string, after: string) {
    if (readers.size >= 4) throw Error("BUSY");
    readers.add(res);
    try {
      let page = await journal.page(journalId, after, 32);
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.flushHeaders();
      let heartbeat = performance.now() + 2000;
      while (!closing && !res.destroyed && !res.writableEnded) {
        for (const entry of page.entries) {
          // A subscriber with a full socket buffer can reconnect from its durable cursor.
          const payload = { workerId: config.workerId, journalId, ...entry };
          if (!res.write("id: " + journalId + ":" + entry.eventSeq + "\ndata: " + JSON.stringify(payload) + "\n\n")) {
            res.end(); return;
          }
          after = entry.eventSeq;
        }
        if (!page.entries.length) {
          if (performance.now() >= heartbeat) {
            if (!res.write(": heartbeat\n\n")) { res.end(); return; }
            heartbeat = performance.now() + 2000;
          }
          await delay(100);
        }
        if (closing || res.destroyed) return;
        page = await journal.page(journalId, after, 32);
      }
    } finally { readers.delete(res); }
  }

  async function apply(mutation: Mutation) {
    if (maintenanceInhibited && ["assign", "demands", "arm"].includes(mutation.op)) throw Error("MAINTENANCE_INHIBITED");
    if (closing || inhibited) throw Error("RECORDING_FAILED");
    const reply = await journal.mutate(mutation);
    control = reply.status;
    return reply;
  }
  const publicLease = (s: ControlStatus) => ({ fence: s.fence, revision: s.revision, acknowledged: s.ack,
    confirmed: s.confirmed && !!s.lease && performance.now() < s.lease.expiresAt, owner: s.lease?.coordinatorId,
    expiresAt: s.lease?.expiresAt, graceEndsAt: s.graceEndsAt, workerMonotonicMs: performance.now() });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!(req.socket instanceof TLSSocket) || !req.socket.authorized) throw Error("FORBIDDEN");
    const fingerprint = req.socket.getPeerCertificate().fingerprint256?.replaceAll(":", "").toLowerCase();
    const principal = principals.get(fingerprint);
    if (!principal) throw Error("FORBIDDEN");
    const url = new URL(req.url!, "https://worker.invalid");
    const path = url.pathname, method = req.method;
    const identityStatus = { protocolVersion: 1, workerId: config.workerId, workerBootId: journal.bootId, journalId: journal.status.journalId };
    if (method === "GET") {
      if (path === "/v1/health") return json(res, 200, identityStatus);
      if (path === "/v1/status") return json(res, 200, { ...identityStatus, ...publicLease(control), actual: actor.status, ...(local && {queue: local.status, localParked: control.localParked, localOrphanUnverified: control.localOrphanUnverified}),
        desired: control.desired, recording: journal.status, listeners: Object.fromEntries(bound), inhibited: inhibited || maintenanceInhibited, maintenanceInhibited, maintenancePaused, desiredRevision: control.revision });
      if (path === "/v1/capabilities") return json(res, 200, { ...identityStatus, role: node.role, profile: node,
        analysisProfileId: profileId(node, 1, { kind: "infinite" }), queue: !!local, ...(config.maintenanceState && {maintenance: 1}), ...(journal.repaired && {generationRepair: 1}), ...(local && {allocationBarrier: 1, schedulingPolicy: "v1", maxDemands: 64}), discovered: actor.capabilities });
      if (path === "/v1/history" || path === "/v1/events") {
        const generation = id(url.searchParams.get("journalId")), after = counter(url.searchParams.get("after") ?? "0");
        if (path.endsWith("/events")) return events(res, generation, after);
        const page = await journal.page(generation, after, Number(url.searchParams.get("limit") ?? 128));
        return json(res, 200, page);
      }
      throw Error("NOT_FOUND");
    }
    if (principal.role !== "coordinator") throw Error("FORBIDDEN");
    const coordinator = principal.coordinatorId!;
    const data = await body(req);
    if (closing || inhibited) throw Error("RECORDING_FAILED");
    if (method === "POST" && path === "/v1/leases") {
      const b = object(data, identityFields);
      const { status } = await apply({ op: "acquire", identity: identity(b, coordinator) });
      return json(res, 200, { ...identityStatus, ...status.lease, revision: status.revision });
    }
    const lease = /^\/v1\/leases\/([\w.-]+)(\/renew)?$/.exec(path);
    if (lease && ((method === "DELETE" && !lease[2]) || (method === "POST" && lease[2]))) {
      const g = guard(object(data, guardFields), coordinator);
      if (g.leaseId !== lease[1]) throw Error("STALE_FENCE");
      await apply({ op: lease[2] ? "renew" : "release", guard: g });
      if (!lease[2] && !closing && !maintenanceInhibited) actor.request("paused");
    } else if (local && method === "POST" && ["/v1/slots/local/park", "/v1/slots/local/arm"].includes(path)) {
      const b = object(data, [...guardFields, "workerBootId", "expectedDemandSetRevision"]);
      const g = guard(b, coordinator);
      if (b.workerBootId !== journal.bootId) throw Error("STALE_BOOT");
      const park = path.endsWith("/park");
      const revision = counter(b.expectedDemandSetRevision as string);
      if (park && !local.allocationReleased) throw Error("ALLOCATION_BUSY");
      const {status} = await apply({op: park ? "park" : "arm", guard: g, expectedRevision: revision});
      return json(res, 200, {...identityStatus, fence: status.fence, revision: status.revision, localParked: status.localParked});
    } else if (method === "POST" && path === "/v1/acks") {
      const b = object(data, [...guardFields, "through"]);
      await apply({ op: "ack", guard: guard(b, coordinator), through: counter(b.through as string) });
    } else if (method === "PUT" && path === "/v1/slots/local/demands" && local) {
      const b = object(data, [...guardFields, "commandId", "expectedDemandSetRevision", "desired"]);
      const g = guard(b, coordinator);
      if (!control.lease || control.lease.leaseId !== g.leaseId || control.fence !== g.fence ||
          performance.now() >= control.lease.expiresAt) throw Error("STALE_FENCE");
      const {desired, demands, revision} = localDemandSet(b.desired, node, journal.bootId);
      const reply = await apply({op: "demands", guard: g, expectedRevision: counter(b.expectedDemandSetRevision as string),
        revision, commandId: id(b.commandId), desired});
      if (!reply.duplicate && !closing && !inhibited && !maintenanceInhibited) {
        local.replace(demands, desired.state, revision, reply.recovered!);
      }
      return json(res, 200, {acceptedDemandSetRevision: revision});
    } else if (method === "PUT" && path === "/v1/slots/deep/assignment" && !local) {
      const b = object(data, [...guardFields, "commandId", "expectedRevision", "desired"]);
      const g = guard(b, coordinator);
      const lease = control.lease;
      if (!lease || lease.leaseId !== g.leaseId || lease.fence !== g.fence ||
          lease.incarnationId !== g.incarnationId || lease.coordinatorId !== g.coordinatorId ||
          performance.now() >= lease.expiresAt) throw Error("STALE_FENCE");
      const { desired, revision, search } = deepAssignment(b.desired, node);
      const reply = await apply({ op: "assign", guard: g, expectedRevision: counter(b.expectedRevision as string),
        revision: counter(revision), commandId: id(b.commandId), desired });
      if (!reply.duplicate && !closing && !inhibited && !maintenanceInhibited) {
        origin = { fence: g.fence, assignmentRevision: revision };
        latestDeep = search;
        if (maintenancePaused) resumeDeep = search;
        else { resumeDeep = undefined; actor.request(search); }
      }
      return json(res, 200, { acceptedRevision: revision });
    } else throw Error("NOT_FOUND");
    json(res, 200, publicLease(control));
  }

  let ready = false;
  const listeners = config.addresses.map(address => {
    const server = createServer({ cert, key, ca, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.2",
      requestTimeout: 5000, headersTimeout: 5000, handshakeTimeout: 5000 }, (req, res) => {
      void handle(req, res).catch((e: Error) => {
        if (res.destroyed) return;
        if (res.headersSent) { res.end("event: gap\ndata: {}\n\n"); return; }
        const code = e.message;
        const status = code === "FORBIDDEN" ? 403 : code === "NOT_FOUND" ? 404 : code === "BODY_TOO_LARGE" ? 413 :
          ["REVISION_CONFLICT", "COMMAND_CONFLICT", "LEASE_BUSY", "STALE_FENCE", "HISTORY_GAP", "INVALID_ACK", "ALLOCATION_BUSY", "ALLOCATION_PARKED", "STALE_BOOT", "LOCAL_ORPHAN_UNVERIFIED"].includes(code) ? 409 :
          ["BUSY", "Journal busy", "RECORDING_FAILED", "MAINTENANCE_INHIBITED"].includes(code) ? 503 : 400;
        json(res, status, { error: /^[A-Z_]+$/.test(code) ? code : "INVALID_REQUEST" });
      });
    });
    server.maxConnections = 32;
    let retry: NodeJS.Timeout | undefined;
    const bind = () => { if (!closing) server.listen(config.port, address); };
    server.on("listening", () => {
      bound.set(address, "listening");
      if (!ready && config.maintenanceState && config.maintenanceReady && config.maintenanceRelease) {
        markMaintenanceReady(config.maintenanceReady, config.maintenanceState, config.workerId, config.maintenanceRelease, journal.bootId, journal.status.journalId);
        ready = true;
      }
    });
    server.on("error", (error: NodeJS.ErrnoException) => {
      bound.set(address, error.code ?? "listen-error");
      if (!closing) retry = setTimeout(bind, 2000);
    });
    bind();
    return { server, stop() { clearTimeout(retry); server.closeAllConnections(); } };
  });
  return { listeners: listeners.map(l => l.server), async close() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    keepAwake(false);
    for (const res of readers) res.end();
    for (const l of listeners) { l.stop(); l.server.close(); }
    let clean = false;
    try {
      if (local) await local.close(); else await actor.close();
      clean = true;
    } finally { await journal.close(clean); }
  } };
}
