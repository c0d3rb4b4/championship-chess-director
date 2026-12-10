import { request, type RequestOptions } from "node:https";
import { createSecureContext } from "node:tls";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { IncomingMessage } from "node:http";
import type { Incoming, ShadowArchive } from "./archive.js";
import { rawRetention, type RawRetention } from "../scheduled-retention.js";
import { id, object } from "../wire.js";

export interface ShadowConfig {
  version: 1;
  coordinatorId: string;
  workerId: string;
  journalId: string;
  analysisProfileId: string;
  endpoints: string[];
  ca: string;
  key: string;
  cert: string;
  archive: string;
  quotaMiB?: number;
  rawRetention?: RawRetention;
}
export function shadowConfig(value: unknown): ShadowConfig {
  const c = object(value, [...connectionFields, "archive", "quotaMiB", "rawRetention"]);
  validateConnection(c);
  if (typeof c.archive !== "string" || !isAbsolute(c.archive) ||
      (c.quotaMiB !== undefined && (!Number.isSafeInteger(c.quotaMiB) || (c.quotaMiB as number) < 1 || (c.quotaMiB as number) > 1024 * 1024)))
    throw Error("INVALID_INSTALLATION");
  return { ...c, rawRetention: rawRetention(c.rawRetention, 30) } as unknown as ShadowConfig;
}
const connectionFields = ["version","coordinatorId","workerId","journalId","analysisProfileId","endpoints","ca","key","cert"];
function validateConnection(c: Record<string,unknown>) {
  if (
    c.version !== 1 ||
    typeof c.analysisProfileId !== "string" ||
    !/^[a-f0-9]{64}$/.test(c.analysisProfileId) ||
    !Array.isArray(c.endpoints) ||
    !c.endpoints.length ||
    c.endpoints.length > 2 ||
    [c.ca, c.cert, c.key].some((p) => typeof p !== "string" || !isAbsolute(p))
  )
    throw Error("INVALID_INSTALLATION");
  id(c.coordinatorId);
  id(c.workerId);
  id(c.journalId);
  for (const value of c.endpoints) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw Error("INVALID_ENDPOINT");
  }
}
export type LocalConnection = Omit<ShadowConfig, "archive" | "quotaMiB" | "rawRetention">;
export function localConnection(value: unknown): LocalConnection {
  const input = object(value, connectionFields);
  validateConnection(input);
  return input as unknown as LocalConnection;
}
export function tlsOptions(c: Pick<ShadowConfig,"ca" | "key" | "cert">): RequestOptions {
  const material = { ca: readFileSync(c.ca), cert: readFileSync(c.cert), key: readFileSync(c.key) };
  createSecureContext(material);
  return { ...material, minVersion: "TLSv1.2", rejectUnauthorized: true, agent: false };
}
export class WorkerClient {
  constructor(
    readonly endpoint: string,
    private readonly tls: RequestOptions,
  ) {}
  async open(path: string, method: string, body: unknown, signal: AbortSignal) {
    const json = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        new URL(path, this.endpoint),
        {
          ...this.tls,
          method,
          signal,
          headers:
            json === undefined
              ? undefined
              : { "content-type": "application/json", "content-length": Buffer.byteLength(json) },
        },
        (response) => {
          clearTimeout(timer);
          resolve(response);
        },
      );
      const timer = setTimeout(() => req.destroy(Error("CONNECT_TIMEOUT")), 5000);
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(json);
    });
  }
  async json(path: string, method: string, body: unknown, signal: AbortSignal) {
    const res = await this.open(path, method, body, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      if ((bytes += chunk.length) > 2 * 1024 * 1024) throw Error("RESPONSE_LIMIT");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (res.statusCode !== 200) throw Error(typeof data?.error === "string" ? data.error : "WORKER_HTTP_ERROR");
    return data;
  }
  async tail(
    worker: string,
    journal: string,
    after: string,
    signal: AbortSignal,
    accept: (rows: { entry: Incoming; receipt: number }[]) => void,
  ) {
    const res = await this.open(
      "/v1/events?" + new URLSearchParams({ journalId: journal, after }),
      "GET",
      undefined,
      signal,
    );
    if (res.statusCode !== 200 || !res.headers["content-type"]?.startsWith("text/event-stream")) {
      res.destroy();
      throw Error(res.statusCode === 409 ? "HISTORY_GAP" : "EVENT_STREAM_UNAVAILABLE");
    }
    res.setTimeout(8000, () => res.destroy(Error("HEARTBEAT_TIMEOUT")));
    res.setEncoding("utf8");
    let buffer = "";
    for await (const chunk of res) {
      buffer += chunk;
      const rows = [];
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        if (end > 2 * 1024 * 1024) throw Error("EVENT_LIMIT");
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith(":")) continue;
        const lines = frame.split("\n");
        if (lines.length !== 2 || !lines[0].startsWith("id: ") || !lines[1].startsWith("data: "))
          throw Error("HISTORY_GAP");
        const entry = JSON.parse(lines[1].slice(6)) as Incoming;
        if (
          entry.workerId !== worker ||
          entry.journalId !== journal ||
          lines[0].slice(4) !== journal + ":" + entry.eventSeq
        )
          throw Error("HISTORY_GAP");
        rows.push({ entry, receipt: Date.now() });
        if (rows.length === 128) accept(rows.splice(0));
      }
      if (rows.length) accept(rows);
      if (buffer.length > 2 * 1024 * 1024) throw Error("EVENT_LIMIT");
    }
    throw Error("STREAM_CLOSED");
  }
}

// A configured generation change still needs the authorized genesis event.
export async function reconcileRecording(client: Pick<WorkerClient, "json">, archive: ShadowArchive, config: LocalConnection,
    status: { recording: {first:string;last:string}; acknowledged:string }, repaired: boolean, signal: AbortSignal) {
  const {workerId, journalId} = config;
  if (!archive.reconcile(workerId,journalId,status.recording,status.acknowledged,repaired)) return;
  const page = await client.json("/v1/history?" + new URLSearchParams({journalId,after:"0",limit:"1"}),"GET",undefined,signal);
  const first = page.entries?.[0];
  if (page.workerId !== workerId || page.journalId !== journalId || page.first !== "1" ||
      page.entries?.length !== 1 || first?.eventSeq !== "1") throw Error("HISTORY_GAP");
  archive.ingest(workerId,journalId,[{entry:{workerId,journalId,eventSeq:first.eventSeq,event:first.event},receipt:Date.now()}]);
}

// Invoked explicitly by the operator. No lease, ACK, assignment, journal open or engine launch.
export async function probeRoutes(c: LocalConnection, role: "deep" | "local" = "deep") {
  const tls = tlsOptions(c);
  return Promise.all(
    c.endpoints.map(async (endpoint, path) => {
      const started = performance.now();
      try {
        const client = new WorkerClient(endpoint, tls);
        const signal = AbortSignal.timeout(5000);
        const cap = await client.json("/v1/capabilities", "GET", undefined, signal);
        if (
          cap.protocolVersion !== 1 ||
          cap.workerId !== c.workerId ||
          cap.journalId !== c.journalId ||
          cap.role !== role ||
          cap.analysisProfileId !== c.analysisProfileId
        )
          return { path, state: "identity-mismatch" };
        const status = await client.json("/v1/status", "GET", undefined, signal);
        if (status.protocolVersion !== 1 || status.workerId !== c.workerId ||
            status.journalId !== c.journalId || status.workerBootId !== cap.workerBootId)
          return { path, state: "identity-mismatch" };
        return {
          path,
          state: "verified",
          workerBootId: id(cap.workerBootId),
          ...(cap.maintenance === 1 && {maintenance: 1, inhibited: status.maintenanceInhibited === true,
            recording: ["ready", "inhibited", "failed"].includes(status.recording?.recording) ? status.recording.recording : "unknown"}),
          elapsedMs: Math.round(performance.now() - started),
        };
      } catch {
        return { path, state: "unavailable" };
      }
    }),
  );
}
