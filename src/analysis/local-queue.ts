import { digest, profileId, installation, searchLimit, type Installation, type Limit, type Position, type Search } from "./contracts.js";
import type { EngineEvent, Segment } from "./engine.js";
import type { ExactRow, ObservedSet } from "./observations.js";

export type Purpose = "live-evaluation" | "live-alternatives" | "variation" | "replay" | "candidate" | "batch";
export type Priority = "visible" | "live-alternatives" | "upcoming" | "background";
export interface Demand {
  id: string; binding: string; position: Position; purpose: Purpose; priority: Priority; multiPv: number;
  budget: Limit; batchId?: string; expiresAt?: number; // worker monotonic time
}
export interface Sample { eventSeq?: string; segment: Segment; row: ExactRow; set?: ObservedSet }
export type QueueMode = "running" | "paused" | "idle";
export interface Charge { spentMs: number; nodes: string; done?: "complete" | "incomplete" | "engine-finished" }
export interface RecoveredJob extends Charge { samples: Sample[]; sets: Sample[]; attempted: boolean }
export function jobId(node: Installation, d: Demand) {
  return digest(["local-job-v1", d.binding, d.position.positionKey, d.batchId ?? null,
    profileId(node, d.budget.kind === "budget" ? d.multiPv : 1, d.budget)]);
}
export function exactSample(event: Extract<EngineEvent, {kind: "line"}>): Sample | undefined {
  const {info, segment} = event;
  if (info?.whiteScore?.bound === "exact" && info.depth !== undefined && info.pv?.length &&
      (info.rank === 1 || (info.rank === undefined && segment.multiPv === 1)))
    return { segment, row: { rank: 1, depth: info.depth, whiteScore: info.whiteScore, pv: info.pv } };
}
type Job = {
  id: string; demands: Demand[]; multiPv: number; budget: Limit;
  admitted: number; lastEnd?: number; attempted: boolean; spentMs: number; nodes: bigint;
  missedSlices: number; done?: "complete" | "incomplete" | "engine-finished";
  samples: Map<number, Sample>; sets: Map<number, Sample>;
};
type Active = { job: Job; segment: Segment; start: number; sliceEnd: number; nodes: bigint; depth?: number;
  initialWatermark: number; nextMilestone: number; metMilestone: boolean };

export const schedulingV1 = Object.freeze({ maxDemands: 64, quickMs: 2000, refineMs: 5000, maxSliceMs: 10000,
  minimumDwellMs: 300, maxMandatoryWaitMs: 15000, agingMs: 4000, firstDepth: 12, depthStep: 4 });
const priority = { visible: 0, "live-alternatives": 1, upcoming: 3, background: 4 };

export class LocalQueue {
  private jobs = new Map<string, Job>();
  private requests = new Map<string, Job>();
  // A batch may disappear and return with the same budget contract. Keep its charged work.
  private finiteAccounts = new Map<string, Job>();
  private active?: Active;
  private mode: "running" | "paused" | "idle" = "idle";
  constructor(private readonly node: Installation, private readonly externalAccounts = false) {
    this.node = installation(node);
    if (node.role !== "local") throw Error("Only a local slot accepts demands");
  }

  replace(demands: readonly Demand[], mode: QueueMode, now: number, recovered: Record<string, RecoveredJob> = {}) {
    if (demands.length > schedulingV1.maxDemands || !["running", "paused", "idle"].includes(mode))
      throw Error("Invalid demand set");
    const groups = new Map<string, Demand[]>(), ids = new Set<string>();
    for (const input of demands) {
      if (!/^[\w.-]{1,128}$/.test(input.id) || !/^[\w.-]{1,160}$/.test(input.binding) ||
          ids.has(input.id) || !Object.hasOwn(priority, input.priority) || input.position.terminal ||
          !["live-evaluation", "live-alternatives", "variation", "replay", "candidate", "batch"].includes(input.purpose) ||
          (input.purpose === "live-alternatives" && input.multiPv < 2) ||
          (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt))) throw Error("Invalid demand");
      const budget = searchLimit(input.budget);
      if ((budget.kind === "budget" && (!input.batchId || !/^[\w.-]{1,128}$/.test(input.batchId))) ||
          (budget.kind === "infinite" && (input.batchId !== undefined || (input.priority === "background" || input.purpose === "batch"))))
        throw Error("Background work requires a finite batch identity");
      profileId(this.node, input.multiPv, budget);
      ids.add(input.id);
      if (input.expiresAt !== undefined && input.expiresAt <= now) continue;
      // Scalar and MultiPV demands may share one automatic job. Fixed-budget profiles must match exactly.
      const id = jobId(this.node, input);
      const group = groups.get(id) ?? [];
      group.push({ ...input, budget });
      groups.set(id, group);
    }
    const next = new Map<string, Job>();
    this.requests.clear();
    for (const [id, group] of groups) {
      const saved = recovered[id];
      const job: Job = this.jobs.get(id) ?? (this.active?.job.id === id ? this.active.job : undefined) ?? this.finiteAccounts.get(id) ?? {
        id, demands: [], budget: group[0].budget, multiPv: 1, admitted: now, attempted: saved?.attempted ?? false,
        spentMs: saved?.spentMs ?? 0, nodes: BigInt(saved?.nodes ?? 0), done: saved?.done, missedSlices: 0,
        samples: new Map(saved?.samples.map(s => [s.segment.multiPv, s])), sets: new Map(saved?.sets.map(s => [s.segment.multiPv, s])),
      };
      job.demands = group;
      job.multiPv = Math.max(...group.map(d => d.multiPv));
      if (job.budget.kind === "budget" && !this.externalAccounts) this.finiteAccounts.set(id, job);
      next.set(id, job);
      for (const demand of group) this.requests.set(demand.id, job);
    }
    this.jobs = next;
    this.mode = mode;
  }

  private eligible(job: Job, now: number) {
    return job.demands.filter(d => d.expiresAt === undefined || d.expiresAt > now);
  }
  private quality(job: Job) {
    return (job.multiPv > 1 ? job.sets : job.samples).get(job.multiPv)?.row.depth ?? 0;
  }
  private slice(job: Job) {
    return job.attempted ? Math.min(schedulingV1.maxSliceMs, schedulingV1.refineMs * (1 + job.missedSlices)) : schedulingV1.quickMs;
  }
  private remaining(job: Job, now: number): Limit | undefined {
    const budget = job.budget;
    if (budget.kind === "infinite") return budget;
    const active = this.active?.job === job ? this.active : undefined;
    const maxTimeMs = budget.maxTimeMs - Math.ceil(job.spentMs + (active ? now - active.start : 0));
    const nodes = budget.maxNodes === undefined ? undefined : BigInt(budget.maxNodes) - job.nodes - (active?.nodes ?? 0n);
    if (maxTimeMs <= 0 || (nodes !== undefined && nodes <= 0n)) return;
    return { kind: "budget", maxTimeMs, maxNodes: nodes?.toString() };
  }

  select(now: number): Search | "paused" | "idle" {
    if (this.mode !== "running") return this.mode;
    if (this.active && now >= this.active.sliceEnd) this.active.job.attempted = true;
    const contenders = [...this.jobs.values()].flatMap(job => {
      const demands = this.eligible(job, now);
      if (!demands.length || job.done || !this.remaining(job, now)) return [];
      const multiPv = Math.max(...demands.map(d => d.multiPv));
      job.multiPv = multiPv;
      const purpose = Math.min(...demands.map(d => priority[d.priority]));
      const running = this.active?.job === job;
      const wait = running ? 0 : now - (job.lastEnd ?? job.admitted);
      const urgent = purpose <= 1 && !job.attempted && !this.quality(job);
      // After mandatory work has had a head start, aged batch jobs join the oldest-first
      // service band too. Otherwise a stable queue of overdue foreground jobs starves a batch forever.
      const overdue = wait >= schedulingV1.maxMandatoryWaitMs * (purpose === 4 ? 2 : 1);
      const cost = job.spentMs + (running ? now - this.active!.start : 0);
      const rank = overdue ? -3 : urgent ? -2 + purpose :
        Math.max(0, Math.max(2, purpose) + Math.min(job.missedSlices, 2) - Math.floor(wait / schedulingV1.agingMs));
      return [{ job, urgent, overdue, rank, wait, cost }];
    });
    contenders.sort((a, b) => a.rank - b.rank || b.wait - a.wait || a.cost - b.cost || a.job.id.localeCompare(b.job.id));
    let next = contenders[0];
    const active = this.active;
    const running = active && contenders.find(c => c.job === active.job && c.job.multiPv === active.segment.multiPv);
    if (active && running && now < active.sliceEnd && !active.metMilestone &&
        (!next.urgent && !next.overdue || now - active.start < schedulingV1.minimumDwellMs)) next = running;
    if (!next) return "paused";
    if (active && next.job === active.job && now >= active.sliceEnd) {
      next.job.attempted = true;
      active.sliceEnd = now + this.slice(next.job);
      active.metMilestone = false;
    }
    const job = next.job, demand = job.demands[0];
    return { jobId: job.id, binding: demand.binding, position: demand.position, multiPv: job.multiPv,
      budget: job.budget, remaining: this.remaining(job, now)! };
  }

  observe(event: EngineEvent, now: number): Charge | undefined {
    if (event.kind === "fault" || event.kind === "capabilities") return;
    if (event.kind === "start") {
      const job = this.jobs.get(event.segment.jobId);
      if (!job) throw Error("Dispatched work has no demand");
      const depth = this.quality(job);
      this.active = { job, segment: event.segment, start: now, sliceEnd: now + this.slice(job), nodes: 0n,
        initialWatermark: depth, nextMilestone: Math.max(schedulingV1.firstDepth, depth + schedulingV1.depthStep), metMilestone: false };
      return;
    }
    const active = this.active;
    if (!active || active.segment.searchId !== event.segment.searchId) return;
    const job = active.job;
    if (event.kind === "end") {
      job.spentMs += now - active.start;
      job.nodes += active.nodes;
      job.attempted = true;
      job.lastEnd = now;
      job.missedSlices = this.quality(job) > active.initialWatermark ? 0 : job.missedSlices + 1;
      this.active = undefined;
      if (job.budget.kind === "budget") {
        if (event.reason === "interrupted") job.done = "incomplete";
        else if (job.budget.maxNodes && job.nodes >= BigInt(job.budget.maxNodes)) job.done = "complete";
        else if (!this.remaining(job, now) || event.reason === "bestmove")
          job.done = job.budget.maxNodes ? "incomplete" : "complete";
      } else if (event.reason === "bestmove") job.done = "engine-finished";
      return { spentMs: job.spentMs, nodes: job.nodes.toString(), done: job.done };
    }
    const { info, segment, coherentObservedSet: set } = event;
    if (!info) return;
    if (info.depth !== undefined) active.depth = info.depth;
    if (info.nodes && BigInt(info.nodes) > active.nodes) active.nodes = BigInt(info.nodes);
    const sample = exactSample(event);
    if (sample) this.retain(job.samples, sample);
    if (set) this.retain(job.sets, { segment, row: set.rows[0], set });
    if (this.quality(job) >= active.nextMilestone) {
      job.attempted = true;
      active.metMilestone = true;
      active.nextMilestone = this.quality(job) + schedulingV1.depthStep;
    }
  }

  private retain(cache: Map<number, Sample>, sample: Sample) {
    if (sample.row.depth >= (cache.get(sample.segment.multiPv)?.row.depth ?? 0)) cache.set(sample.segment.multiPv, sample);
  }

  // During disconnected grace only an already running, still eligible segment may continue.
  canContinue(segment: Segment, now: number) {
    const job = this.jobs.get(segment.jobId);
    return this.mode === "running" && job === this.active?.job && !!job && !job.done &&
      this.eligible(job, now).some(d => d.multiPv === segment.multiPv) && !!this.remaining(job, now);
  }

  read(id: string, now: number) {
    const job = this.requests.get(id);
    const demand = job && this.eligible(job, now).find(d => d.id === id);
    if (!job || !demand) return;
    const sample = demand.multiPv > 1 ? job.sets.get(demand.multiPv) : job.samples.get(1) ?? job.samples.get(2);
    const active = this.active?.job === job ? this.active : undefined;
    return { jobId: job.id, purpose: demand.purpose, priority: demand.priority, sample, state: job.done ?? (sample ? "available" : "pending"),
      cached: !!sample && sample.segment.searchId !== active?.segment.searchId, currentSearchId: active?.segment.searchId,
      currentDepth: active?.depth,
      queueWaitMs: active || job.done ? 0 : Math.max(0, Math.floor(now - (job.lastEnd ?? job.admitted))),
      spentMs: job.spentMs + (active ? now - active.start : 0),
      nodes: (job.nodes + (active?.nodes ?? 0n)).toString() };
  }
}
