import { randomUUID } from "node:crypto";
import type { RawRetention, RetentionStatus } from "./scheduled-retention.js";
import { Worker } from "node:worker_threads";
import type { Dispatch } from "./local-ledger.js";
import type { ControlReply, ControlStatus, Mutation } from "./control.js";
import type { Bounds, JournalDb, Page, Recorded } from "./journal-db.js";

type Committed = Bounds & { storage: ReturnType<JournalDb["storage"]> };
interface Reply { resolve: (value: unknown) => void; reject: (error: Error) => void }

// Only committed rows have a sequence. Batch writes and paged reads never run SQLite on the engine thread.
export class WorkerJournal {
  readonly bootId = randomUUID();
  private restoredGeneration = false;
  get repaired() { return this.restoredGeneration; }
  private worker: Worker;
  private rpcId = 0;
  private replies = new Map<number, Reply>();
  private queue: Recorded[] = [];
  private drops = 0;
  private timer?: NodeJS.Timeout;
  private writing?: Promise<void>;
  private closing = false;
  private failed?: Error;
  private pressured = false;
  private committed!: Committed;
  private retention?: RetentionStatus;
  private ready: Promise<void>;

  private constructor(path: string, workerId: string, private readonly halt: (reason: string) => void, writer: URL, quotaMiB: number, retention?: RawRetention, maintenanceState?: string) {
    this.worker = new Worker(writer, { workerData: { path, workerId, bootId: this.bootId, quotaMiB, retention, maintenanceState } });
    this.ready = new Promise<Committed & { repaired: boolean }>((resolve, reject) =>
      this.replies.set(0, { resolve: v => resolve(v as Committed & { repaired: boolean }), reject }))
      .then(({ repaired, ...bounds }) => { this.restoredGeneration = repaired; this.commit(bounds); });
    this.worker.on("message", ({ id, result, error, retention, bounds }) => {
      if (retention) {
        this.retention = retention;
        this.commit(bounds);
        return;
      }
      const reply = this.replies.get(id);
      this.replies.delete(id);
      if (error) reply?.reject(Error(error)); else reply?.resolve(result);
    });
    this.worker.on("error", e => this.fail(e instanceof Error ? e : Error(String(e))));
    this.worker.on("exit", () => { if (!this.closing || this.replies.size) this.fail(Error("Journal writer exited")); });
  }

  static async open(path: string, workerId: string, halt: (reason: string) => void,
      quotaMiB = 8192, writer = new URL("./journal-writer.mjs", import.meta.url), retention?: RawRetention, maintenanceState?: string) {
    const journal = new WorkerJournal(path, workerId, halt, writer, quotaMiB, retention, maintenanceState);
    try { await journal.ready; return journal; }
    catch (error) { await journal.worker.terminate(); throw error; }
  }

  get status() { return { ...this.committed, retention: this.retention, bootId: this.bootId, recording: this.failed ? "failed" :
    this.pressured ? "inhibited" : "ready", error: this.failed?.message }; }

  private commit(bounds: Committed) {
    this.committed = bounds;
    if (bounds.storage.highWater && !this.pressured) {
      this.pressured = true;
      this.halt("Journal storage at high-water mark");
    }
  }
  private fail(error: Error) {
    if (this.failed) return;
    this.failed = error;
    clearTimeout(this.timer);
    for (const reply of this.replies.values()) reply.reject(error);
    this.replies.clear();
    this.halt(error.message);
  }
  private rpc<T>(request: object): Promise<T> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.replies.size > 64) return Promise.reject(Error("Journal busy"));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.rpcId;
      this.replies.set(id, { resolve: value => resolve(value as T), reject });
      this.worker.postMessage({ id, ...request });
    });
  }
  record(event: { kind: string; segment?: { searchId: string } } & Record<string, unknown>) {
    if (this.failed || this.closing) return;
    if (this.queue.length >= 512) this.drops++;
    else this.queue.push({ ...event, bootId: this.bootId, utcMs: Date.now(), monotonicMs: performance.now() });
    if (this.queue.length >= 384 && !this.pressured) {
      this.pressured = true;
      this.halt("Journal backlog at high-water mark");
    }
    if (this.queue.length >= 128) this.flush();
    else if (!this.timer && !this.writing) this.timer = setTimeout(() => this.flush(), 100);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing || !this.queue.length || this.failed) return;
    const batch = this.queue.splice(0, 128);
    // Insert the gap before any subsequently admitted rows, after every preceding accepted row.
    if (this.drops) {
      this.queue.push({ kind: "recording-gap", reason: "writer-overflow", dropped: this.drops,
        utcMs: Date.now(), bootId: this.bootId });
      this.drops = 0;
    }
    this.writing = this.rpc<Committed>({ op: "write", batch }).then(bounds => this.commit(bounds),
      error => this.fail(error)).finally(() => { this.writing = undefined; this.flush(); });
  }
  async dispatch(dispatch: Dispatch | string) {
    // The preceding end and its actual cumulative charge must commit before another reservation.
    await this.drain();
    this.commit(await this.rpc<Committed>({op: "dispatch", dispatch}));
  }
  control() { return this.rpc<ControlStatus>({ op: "control" }); }
  async mutate(mutation: Mutation) {
    try {
      if (mutation.op === "demands" || mutation.op === "park") await this.drain();
      const reply = await this.rpc<ControlReply & { bounds: Committed }>({ op: "mutate", mutation });
      this.commit(reply.bounds);
      return reply;
    }
    catch (error) {
      if (!["HISTORY_GAP", "LEASE_BUSY", "STALE_FENCE", "INVALID_ACK", "COMMAND_CONFLICT", "REVISION_CONFLICT",
          "LOCAL_ORPHAN_UNVERIFIED", "FINITE_HISTORY_UNVERIFIED", "ALLOCATION_BUSY", "ALLOCATION_PARKED", "Invalid counter", "Journal busy"].includes((error as Error).message)) this.fail(error as Error);
      throw error;
    }
  }
  async drain() {
    this.flush();
    while (this.writing) await this.writing;
    if (this.failed) throw this.failed;
  }
  page(journalId: string, after: string, limit = 128) {
    if (this.closing) return Promise.reject(Error("Journal closed"));
    return this.rpc<Page>({ op: "page", journalId, after, limit });
  }
  async close(clean = true) {
    this.closing = true;
    try { await this.drain(); await this.rpc({ op: "close", clean }); }
    finally { await this.worker.terminate(); }
  }
}
