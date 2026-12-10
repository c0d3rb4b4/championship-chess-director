import { setTimeout as sleep } from "node:timers/promises";
import { demandId } from "./local-needs.js";
import { installation, profileId } from "../contracts.js";
import { id } from "../wire.js";
import type { DeepSource } from "./projection.js";
import type { Binding, ShadowArchive } from "./archive.js";
import { tlsOptions, reconcileRecording, WorkerClient, type LocalConnection } from "./worker-client.js";

export interface LocalRecording {
  state: "connecting" | "recording" | "blocked" | "backoff";
  worker: string;
  journal: string;
  path: number;
  boot?: string;
  cursor?: string;
  reason?: string;
  queue?: { sampledAt: number; demands: number; pending: number; oldestWaitMs: number; cachedDepth?: number; currentDepth?: number };

}

// Runs on the deep recorder's archive thread. This reader never leases, arms or starts the local worker.
export async function recordLocal(config: LocalConnection, archive: ShadowArchive, signal: AbortSignal,
  report: (state: LocalRecording) => void,
  projection?: {scenes:()=>import("./scene-projection.js").ScalarTarget[]; binding:()=>Binding|undefined; source:(s:DeepSource)=>void}) {
  const { workerId: worker, journalId: journal } = config;
  const tls = tlsOptions(config);
  const clients = config.endpoints.map(url => new WorkerClient(url, tls));
  let path = 0;
  while (!signal.aborted) {
    const client = clients[path];
    const base = { worker, journal, path };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      report({ ...base, state: "connecting" });
      const [cap, status] = await Promise.all(["/v1/capabilities", "/v1/status"].map(
        route => client.json(route, "GET", undefined, signal)));
      if ([cap, status].some(x => x.protocolVersion !== 1 || x.workerId !== worker || x.journalId !== journal) ||
          cap.workerBootId !== status.workerBootId || cap.role !== "local" || !cap.queue ||
          cap.profile?.role !== "local" || cap.analysisProfileId !== config.analysisProfileId ||
          profileId(installation(cap.profile), 1, {kind:"infinite"}) !== config.analysisProfileId)
        throw Error("WORKER_IDENTITY");
      const boot = id(cap.workerBootId);
      if (status.maintenanceInhibited === true) throw Error("MAINTENANCE_INHIBITED");
      if (status.recording?.recording !== "ready") throw Error("RECORDING_FAILED");
      const node=installation(cap.profile);
      function stage(s:typeof status) {
        const b=projection?.binding();
        if (s.confirmed!==true || s.owner!==config.coordinatorId || s.localParked!==false ||
            s.localOrphanUnverified!==false || !Number.isFinite(s.workerMonotonicMs) ||
            !(s.expiresAt>s.workerMonotonicMs) || s.inhibited) return;
        for(const target of projection?.scenes()??[]) archive.stageScene({node,worker,journal,boot,fence:s.fence,revision:s.revision,
          workerNow:s.workerMonotonicMs,receivedThrough:Date.now()},target);
        if(b) archive.stageAlternatives({node,worker,journal,boot,fence:s.fence,revision:s.revision,authority:b,
          purpose:"live-alternatives",demandId:demandId(b,"alternatives"),positionKey:b.positionKey,workerNow:s.workerMonotonicMs,receivedThrough:Date.now()},b);
      }
      await reconcileRecording(client,archive,config,status,cap.generationRepair === 1,signal);
      projection?.source({worker,journal,profile:profileId(node,2,{kind:"infinite"})});
      let cursor = archive.cursor(worker, journal);
      const queueSummary = (s: typeof status) => {
        const demands: Array<{view?: {sample?: {row?: {depth?: unknown}}; queueWaitMs?: unknown; state?: string}}> = Array.isArray(s.queue?.demands) ? s.queue.demands.slice(0, 64) : [];
        const depths = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1024;
        const cached: number[] = demands.map(d => d?.view?.sample?.row?.depth).filter(depths);
        const waiting = demands.map(d => d?.view?.queueWaitMs).filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
        return { sampledAt: Date.now(), demands: demands.length, pending: demands.filter(d => d?.view?.state === "pending").length,
          oldestWaitMs: Math.max(0, ...waiting), ...(cached.length && {cachedDepth: Math.max(...cached)}),
          ...(depths(s.actual?.depth) && {currentDepth: s.actual.depth}) };
      };
      let queue: LocalRecording["queue"] = queueSummary(status);
      const publish = () => { timer = undefined; report({ ...base, state: "recording", boot, cursor, queue }); };
      publish();
      stage(status);
      const session = new AbortController(), active = AbortSignal.any([signal,session.signal]);
      const stream = client.tail(worker, journal, cursor, active, rows => {
        cursor = archive.ingest(worker, journal, rows);
        // No per-event messages on the programme thread.
        timer ??= setTimeout(publish, 250);
      });
      const monitor = (async () => {
        while (!active.aborted) {
          await sleep(2000, undefined, {signal:active});
          const sample=await client.json("/v1/status","GET",undefined,active);
          if (sample.workerId!==worker || sample.journalId!==journal) throw Error("WORKER_IDENTITY");
          if (sample.workerBootId!==boot) throw Error("WORKER_REBOOTED");
          if (sample.recording?.recording!=="ready" || sample.inhibited) throw Error("RECORDING_FAILED");
          if (archive.pressured()) throw Error("ARCHIVE_PRESSURE");
          queue = queueSummary(sample);
          if (!timer) publish();
          stage(sample);
        }
      })();
      try { await Promise.race([stream,monitor]); }
      finally { session.abort(); await Promise.allSettled([stream,monitor]); }
    } catch (error) {
      if (signal.aborted) return;
      const reason = (error as Error).message;
      if (["WORKER_IDENTITY","HISTORY_GAP","EVENT_CONFLICT","INVALID_EVENT","Invalid counter",
        "RECORDING_FAILED","ARCHIVE_PRESSURE","EVENT_LIMIT"].includes(reason)) {
        report({ ...base, state:"blocked", reason });
        archive.gap(worker, journal, reason, {path});
        return;
      }
      report({ ...base, state:"backoff", reason:reason === "MAINTENANCE_INHIBITED" ? reason : "CONNECTION_LOST" });
      path = (path + 1) % clients.length;
    } finally { clearTimeout(timer); }
    await sleep(1000, undefined, {signal}).catch(() => {});
  }
}
