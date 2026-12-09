import type { DatabaseSync } from "node:sqlite";
import type { ControlStatus } from "./control.js";
import type { Segment, EngineEvent } from "./engine.js";
import { exactSample, type Charge, type RecoveredJob } from "./local-queue.js";
import type { Recorded } from "./journal-db.js";

export interface Dispatch {
  dispatchId: string;
  jobId: string;
  multiPv: number;
  finite: boolean;
  demandSetRevision: string;
  fence: string;
  demandIds: string[];
}

// All methods run on the journal writer, in the same transaction as the corresponding event.
export class LocalLedger {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_accounts(job TEXT PRIMARY KEY, spent REAL NOT NULL, nodes TEXT NOT NULL, done TEXT);
      CREATE TABLE IF NOT EXISTS local_dispatch(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        id TEXT UNIQUE NOT NULL, job TEXT NOT NULL, finite INTEGER NOT NULL, started REAL, elapsed REAL NOT NULL, nodes TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_results(job TEXT NOT NULL, width INTEGER NOT NULL, kind TEXT NOT NULL,
        depth INTEGER NOT NULL, seq INTEGER NOT NULL REFERENCES events(seq), PRIMARY KEY(job,width,kind));
      CREATE INDEX IF NOT EXISTS local_results_seq ON local_results(seq);
    `);
  }
  reserve(d: Dispatch, control: ControlStatus, now: number) {
    if (
      control.localOrphanUnverified || control.localParked || !control.confirmed ||
      !control.lease ||
      now >= control.lease.expiresAt ||
      control.fence !== d.fence ||
      control.revision !== d.demandSetRevision
    )
      throw Error("STALE_DISPATCH");
    const account = this.db.prepare("SELECT done FROM local_accounts WHERE job=?").get(d.jobId);
    if (account?.done) throw Error("JOB_FINISHED");
    this.db
      .prepare("INSERT INTO local_dispatch VALUES(1,?,?,?,NULL,0,'0')")
      .run(d.dispatchId, d.jobId, Number(d.finite));
  }
  cancel(dispatchId: string) {
    this.db.prepare("DELETE FROM local_dispatch WHERE id=? AND started IS NULL").run(dispatchId);
  }
  recover(): object | undefined {
    const r = this.db.prepare("SELECT * FROM local_dispatch").get();
    if (!r) return;
    const saved = this.db.prepare("SELECT * FROM local_accounts WHERE job=?").get(r.job);
    this.save(String(r.job), {
      spentMs: Number(saved?.spent ?? 0) + Number(r.elapsed),
      nodes: (BigInt(String(saved?.nodes ?? 0)) + BigInt(String(r.nodes))).toString(),
      done: r.finite ? "incomplete" : undefined,
    });
    this.db.exec("DELETE FROM local_dispatch");
    return {
      kind: "recording-gap",
      reason: "uncertain-local-dispatch",
      dispatchId: r.id,
      jobId: r.job,
      finiteBudgetIncomplete: !!r.finite,
      knownSegmentMs: r.elapsed,
      knownSegmentNodes: r.nodes,
    };
  }
  private save(job: string, a: Charge) {
    this.db
      .prepare("INSERT OR REPLACE INTO local_accounts VALUES(?,?,?,?)")
      .run(job, a.spentMs, a.nodes, a.done ?? null);
  }
  observe(row: Recorded, seq: bigint | number) {
    if (!row.dispatchId || !row.segment) return;
    const segment = row.segment as Segment;
    const current = this.db
      .prepare("SELECT * FROM local_dispatch WHERE id=? AND job=?")
      .get(String(row.dispatchId), segment.jobId);
    if (!current) throw Error("Missing dispatch reservation");
    if (row.kind === "start") {
      this.db.prepare("UPDATE local_dispatch SET started=?").run(Number(row.monotonicMs));
    } else if (row.kind === "line") {
      const line = row as unknown as Extract<EngineEvent, { kind: "line" }>;
      const nodes = BigInt(line.info?.nodes ?? "0");
      this.db
        .prepare("UPDATE local_dispatch SET elapsed=max(elapsed,?-started), nodes=?")
        .run(Number(row.monotonicMs), nodes > BigInt(String(current.nodes)) ? nodes.toString() : current.nodes);
      const retain = (kind: string, depth: number) =>
        this.db
          .prepare(
            `INSERT INTO local_results VALUES(?,?,?,?,?)
        ON CONFLICT(job,width,kind) DO UPDATE SET depth=excluded.depth, seq=excluded.seq WHERE excluded.depth>=depth`,
          )
          .run(segment.jobId, segment.multiPv, kind, depth, seq);
      const sample = exactSample(line);
      if (sample) retain("scalar", sample.row.depth);
      if (line.coherentObservedSet) retain("set", line.coherentObservedSet.rows[0].depth);
    } else if (row.kind === "end") {
      this.save(segment.jobId, row.charge as Charge);
      this.db.prepare("DELETE FROM local_dispatch WHERE id=?").run(String(row.dispatchId));
    }
  }
  load(ids: string[]): Record<string, RecoveredJob> {
    const result: Record<string, RecoveredJob> = {};
    const account = this.db.prepare("SELECT * FROM local_accounts WHERE job=?");
    const results = this.db.prepare(`SELECT r.kind,e.payload,CAST(e.seq AS TEXT) seq FROM local_results r
      JOIN events e ON e.seq=r.seq WHERE r.job=?`);
    for (const id of new Set(ids)) {
      const a = account.get(id);
      const saved: RecoveredJob = {
        spentMs: Number(a?.spent ?? 0),
        nodes: String(a?.nodes ?? "0"),
        attempted: !!a,
        done: (a?.done as Charge["done"]) ?? undefined,
        samples: [],
        sets: [],
      };
      for (const r of results.iterate(id)) {
        const line = JSON.parse(String(r.payload)) as Extract<EngineEvent, { kind: "line" }>;
        const sample =
          r.kind === "scalar"
            ? exactSample(line)!
            : { segment: line.segment, row: line.coherentObservedSet!.rows[0], set: line.coherentObservedSet };
        (r.kind === "scalar" ? saved.samples : saved.sets).push({ ...sample, eventSeq: String(r.seq) });
      }
      result[id] = saved;
    }
    return result;
  }
}
