import { setTimeout as sleep } from "node:timers/promises";
import { installation, profileId } from "../contracts.js";
import { id } from "../wire.js";
import type { ShadowArchive } from "./archive.js";
import { tlsOptions, WorkerClient, type LocalConnection } from "./worker-client.js";

export interface LocalRecording {
  state: "connecting" | "recording" | "blocked" | "backoff";
  worker: string;
  journal: string;
  path: number;
  boot?: string;
  cursor?: string;
  reason?: string;
}

// Runs on the deep recorder's archive thread. This reader never leases, arms or starts the local worker.
export async function recordLocal(config: LocalConnection, archive: ShadowArchive, signal: AbortSignal,
  report: (state: LocalRecording) => void) {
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
      if (status.recording?.recording !== "ready") throw Error("RECORDING_FAILED");
      archive.reconcile(worker, journal, status.recording, status.acknowledged);
      let cursor = archive.cursor(worker, journal);
      const publish = () => { timer = undefined; report({ ...base, state: "recording", boot, cursor }); };
      publish();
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
      report({ ...base, state:"backoff", reason:"CONNECTION_LOST" });
      path = (path + 1) % clients.length;
    } finally { clearTimeout(timer); }
    await sleep(1000, undefined, {signal}).catch(() => {});
  }
}
