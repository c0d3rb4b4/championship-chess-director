import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ControlStatus } from "./control.js";
import type { Installation, Search } from "./contracts.js";
import { NativeEngine } from "./engine.js";
import type { WorkerJournal } from "./journal.js";
import type { Dispatch } from "./local-ledger.js";
import { LocalQueue, jobId, type Demand, type QueueMode, type RecoveredJob } from "./local-queue.js";

export function leasePhase(c: ControlStatus, now: number) {
  return c.confirmed && c.lease && now < c.lease.expiresAt
    ? "confirmed"
    : c.graceEndsAt !== undefined && now < c.graceEndsAt
      ? "grace"
      : "paused";
}
function matches(s: Search | QueueMode, permit: Dispatch) {
  return typeof s !== "string" && s.jobId === permit.jobId && s.multiPv === permit.multiPv;
}

// A permit authorizes at most one go. Recheck after both SQLite latency and UCI initialization.
// The queue handles charging and stop output; no contender is sent to the engine while it drains.
export class DurableLocalSlot {
  readonly actor: NativeEngine;
  private readonly queue: LocalQueue;
  private demands: Demand[] = [];
  private mode: QueueMode = "idle";
  private revision?: string;
  private permit?: Dispatch;
  private active?: { search: Search; dispatch: Dispatch };
  private pending?: Promise<void>;
  private closing = false;
  private failed = false;
  private readonly timer: NodeJS.Timeout;
  constructor(
    private readonly node: Installation,
    launch: () => ChildProcessWithoutNullStreams,
    private readonly journal: WorkerJournal,
    private readonly control: () => ControlStatus,
    private readonly now = () => performance.now(),
  ) {
    this.queue = new LocalQueue(node, true);
    this.actor = new NativeEngine(
      node,
      launch,
      (event) => {
        const time = this.now();
        const charge = this.queue.observe(event, time);
        const d = this.active?.dispatch;
        this.journal.record({
          ...event,
          ...(d &&
            "segment" in event && { dispatchId: d.dispatchId, demandSetRevision: d.demandSetRevision, fence: d.fence }),
          ...(charge && { charge }),
        });
        if (event.kind === "end") {
          this.active = undefined;
          if (!this.closing) this.actor.request("paused");
          queueMicrotask(() => this.tick());
        }
      },
      undefined,
      (search) => {
        const p = this.permit;
        if (!p || !this.allowed(p) || !matches(search, p)) return false;
        this.permit = undefined;
        this.active = { search, dispatch: p };
        return true;
      },
    );
    this.timer = setInterval(() => this.tick(), 50);
    this.timer.unref();
  }
  get allocationReleased() {
    return this.mode === "idle" && this.demands.length === 0 && !this.failed &&
      !this.active && !this.pending && !this.permit && this.actor.status.phase === "off";
  }
  get status() {
    const time = this.now();
    return {
      state: this.mode,
      demandSetRevision: this.revision,
      leasePhase: leasePhase(this.control(), time),
      dispatch: this.active?.dispatch,
      inhibited: this.failed,
      demands: this.demands.map((d) => ({ id: d.id, view: this.queue.read(d.id, time) })),
    };
  }
  replace(demands: Demand[], mode: QueueMode, revision: string, recovered: Record<string, RecoveredJob>) {
    this.queue.replace(demands, mode, this.now(), recovered);
    this.demands = demands;
    this.mode = mode;
    this.revision = revision;
    this.tick();
  }
  private maintenancePaused = false;
  setMaintenancePaused(paused: boolean) {
    this.maintenancePaused = paused;
    this.tick();
  }
  inhibit() {
    this.failed = true;
    if (!this.closing) this.actor.request("paused");
  }
  private allowed(p: Dispatch) {
    const c = this.control(),
      now = this.now();
    return (
      !this.closing &&
      !this.failed && !this.maintenancePaused &&
      this.journal.status.recording === "ready" &&
      leasePhase(c, now) === "confirmed" &&
      c.revision === this.revision &&
      c.revision === p.demandSetRevision &&
      c.fence === p.fence &&
      matches(this.queue.select(now), p)
    );
  }
  private run(action: () => Promise<void>) {
    this.pending = action()
      .catch((e: Error) => {
        if (e.message !== "STALE_DISPATCH") {
          this.journal.record({ kind: "local-inhibited", reason: e.message });
          this.inhibit();
        }
      })
      .finally(() => {
        this.pending = undefined;
        if (!this.failed) this.tick();
      });
  }
  tick() {
    if (this.closing || this.failed) return;
    const now = this.now(),
      control = this.control();
    const phase = leasePhase(control, now);
    const confirmed = phase === "confirmed" && control.revision === this.revision;
    const active = this.active;
    if (active) {
      const segment = this.actor.status.segment;
      const keep = !this.maintenancePaused && (confirmed
        ? matches(this.queue.select(now), active.dispatch)
        : phase === "grace" && segment && this.queue.canContinue(segment, now));
      this.actor.request(keep ? active.search : this.mode === "idle" && !this.maintenancePaused ? "idle" : "paused");
      return;
    }
    if (this.pending) return;
    const next = this.maintenancePaused ? "paused" : confirmed ? this.queue.select(now) : this.mode === "idle" ? "idle" : "paused";
    const p = this.permit;
    if (p && !this.allowed(p)) {
      this.permit = undefined;
      this.actor.request(this.mode === "idle" ? "idle" : "paused");
      this.run(() => this.journal.dispatch(p.dispatchId));
    } else if (typeof next === "string" || p) {
      this.actor.request(next);
    } else {
      const dispatch: Dispatch = {
        dispatchId: randomUUID(),
        jobId: next.jobId,
        finite: next.budget.kind === "budget",
        multiPv: next.multiPv,
        demandSetRevision: control.revision,
        fence: control.fence,
        demandIds: this.demands
          .filter((d) => jobId(this.node, d) === next.jobId && (d.expiresAt === undefined || now < d.expiresAt))
          .map((d) => d.id),
      };
      this.run(async () => {
        await this.journal.dispatch(dispatch);
        this.permit = dispatch;
      });
    }
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.pending;
    try {
      if (this.permit) await this.journal.dispatch(this.permit.dispatchId);
    } finally {
      this.permit = undefined;
      await this.actor.close();
    }
  }
}
