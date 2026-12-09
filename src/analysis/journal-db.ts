import { consumeOrphanProof } from "./maintenance-state.js";
import { randomUUID } from "node:crypto";
import { statfsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LocalLedger, type Dispatch } from "./local-ledger.js";
import { LeaseControl, type Mutation } from "./control.js";
import { counter, integer } from "./contracts.js";
import { repairMarker, type GenerationRepair } from "./generation-repair.js";
import { reusableBytes, runRetention, type RawRetention } from "./scheduled-retention.js";
import { retireWorkerRawCycle, retentionSchema } from "./journal-retention.js";

// Lives on the worker's dedicated writer thread. All cursor arithmetic stays in SQLite or bigint.
export class JournalDb {
  private readonly lock: DatabaseSync;
  private readonly db!: DatabaseSync;
  readonly journalId: string;
  readonly repaired: boolean;
  readonly local: LocalLedger;
  readonly control: LeaseControl;
  constructor(private readonly path: string, readonly workerId: string, readonly bootId: string,
      private readonly quotaMiB = 8192, repair?: GenerationRepair, maintenanceState?: string) {
    integer(quotaMiB, 1, 1024 * 1024, "journal quota MiB");
    this.lock = new DatabaseSync(path + ".lock");
    try {
      this.lock.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER)");
      const reconciled = maintenanceState !== undefined && consumeOrphanProof(maintenanceState, workerId);
      this.db = new DatabaseSync(path);
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      const pageSize = Number(this.db.prepare("PRAGMA page_size").get()!.page_size);
      this.db.exec("PRAGMA max_page_count=" + Math.floor(quotaMiB * 1024 * 1024 / pageSize));
      const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
      if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) throw Error("Unsupported journal schema");
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker TEXT NOT NULL, journal TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS active_searches (search TEXT PRIMARY KEY, segment TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS session (singleton INTEGER PRIMARY KEY CHECK(singleton=1), boot TEXT NOT NULL);
      `);
      retentionSchema(this.db, repair || version === 5 ? 5 : 4);
      this.db.exec("CREATE TABLE IF NOT EXISTS generation_origin (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL)");
      if (repair) {
        if (version !== 0 || repair.workerId !== workerId) throw Error("Generation target must be a fresh journal");
        this.db.prepare("INSERT INTO identity VALUES (1, ?, ?)").run(workerId, repair.journalId);
        this.db.prepare("INSERT INTO generation_origin VALUES (1, ?)").run(JSON.stringify(repair));
        this.append(repairMarker(repair));
      } else {
        this.db.prepare("INSERT OR IGNORE INTO identity VALUES (1, ?, ?)").run(workerId, randomUUID());
      }
      this.repaired = !!this.db.prepare("SELECT 1 FROM generation_origin").get();
      if (this.repaired !== (!!repair || version === 5)) throw Error("Missing or unexpected journal generation provenance");
      const row = this.db.prepare("SELECT worker, journal FROM identity").get()!;
      if (row.worker !== workerId) throw Error("Journal belongs to another worker");
      this.journalId = String(row.journal);
      this.control = new LeaseControl(this.db, this.journalId);
      this.local = new LocalLedger(this.db);
      const uncertain = this.local.recover();
      if (uncertain) this.append({ ...uncertain, recoveredByBootId: bootId, utcMs: Date.now() });
      const previous = this.db.prepare("SELECT boot FROM session").get();
      // The SQLite writer can survive the service/engine in a different failure order.
      // A missing clean close while local execution was armed cannot prove its child is gone.
      if (maintenanceState && !reconciled && (previous || this.control.status().localOrphanUnverified))
        throw Error("ORPHAN_RECONCILIATION_REQUIRED");
      if (reconciled) this.db.exec("UPDATE local_allocation SET orphan=0");
      else if (previous && (version < 3 || !this.control.status().localParked))
        this.db.exec("UPDATE local_allocation SET orphan=1");
      this.db.exec("UPDATE local_allocation SET parked=1");
      if (previous) this.append({ kind: "recording-gap", reason: "unclean-worker-exit", previousBootId: previous.boot,
        recoveredByBootId: bootId, utcMs: Date.now() });
      this.db.prepare("INSERT OR REPLACE INTO session VALUES (1, ?)").run(bootId);
      for (const active of this.db.prepare("SELECT segment FROM active_searches").all()) {
        this.append({ kind: "recording-gap", reason: "unclean-search-end", segment: JSON.parse(String(active.segment)),
          recoveredByBootId: bootId, utcMs: Date.now() });
      }
      this.db.exec("DELETE FROM active_searches; COMMIT");
    } catch (e) {
      this.db!?.close();
      this.lock.close();
      throw e;
    }
  }

  private rollback() {
    // SQLITE_FULL can already have rolled back. Preserve the original write error.
    try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
  }
  private append(payload: object) {
    return this.db.prepare("INSERT INTO events(payload) VALUES (?)").run(JSON.stringify(payload)).lastInsertRowid;
  }

  write(batch: Recorded[]) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const start = this.db.prepare("INSERT INTO active_searches VALUES (?, ?)");
      const end = this.db.prepare("DELETE FROM active_searches WHERE search=?");
      for (const event of batch) {
        if (event.kind === "start" && event.segment) start.run(event.segment.searchId, JSON.stringify(event.segment));
        if (event.kind === "end" && event.segment) end.run(event.segment.searchId);
        this.local.observe(event, this.append(event));
      }
      this.db.exec("COMMIT");
    } catch (error) { this.rollback(); throw error; }
    return this.bounds();
  }

  mutate(request: Mutation, now: number) {
    if (this.repaired && request.op === "demands") {
      const { demands } = request.desired as { demands: Array<{ budget: { kind: string } }> };
      if (demands.some(demand => demand.budget.kind !== "infinite")) throw Error("FINITE_HISTORY_UNVERIFIED");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.control.apply(request, now, this.bounds().last);
      if (!result.duplicate && (request.op === "assign" || request.op === "demands" || request.op === "acquire" || request.op === "release" || request.op === "park" || request.op === "arm"))
        this.append({ kind: request.op, bootId: this.bootId, utcMs: Date.now(), fence: result.status.fence,
          ...((request.op === "park" || request.op === "arm") && {revision: request.expectedRevision}),
          ...((request.op === "assign" || request.op === "demands") && { revision: request.revision, desired: request.desired }) });
      if (!result.duplicate && request.op === "demands") {
        const { demands } = request.desired as { demands: Array<{jobId: string}> };
        result.recovered = this.local.load(demands.map(d => d.jobId));
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.rollback(); throw error; }
  }

  dispatch(d: Dispatch | string, now: number) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (typeof d === "string") this.local.cancel(d);
      else this.local.reserve(d, this.control.status(), now);
      this.append(typeof d === "string" ? {kind: "dispatch-cancelled", dispatchId: d, utcMs: Date.now()} :
        {kind: "dispatch-reserved", ...d, utcMs: Date.now()});
      this.db.exec("COMMIT");
    } catch (error) { this.rollback(); throw error; }
  }

  bounds() {
    const row = this.db.prepare(`SELECT (SELECT CAST(MIN(seq) AS TEXT) FROM events
      WHERE seq>(SELECT retired FROM spool_retention WHERE singleton=1)) AS first,
      (SELECT CAST(seq AS TEXT) FROM sqlite_sequence WHERE name='events') AS last`).get()!;
    const last = String(row.last ?? "0");
    return { workerId: this.workerId, journalId: this.journalId,
      first: String(row.first ?? (last === "0" ? "0" : (BigInt(last) + 1n).toString())), last };
  }
  retain(config: RawRetention, now = Date.now()) {
    return runRetention(config, this.path,
      () => retireWorkerRawCycle(this.db, this.workerId, this.journalId, config.directory, config.days, now), now);
  }
  storage() {
    const mainBytes = statSync(this.path).size;
    const walBytes = statSync(this.path + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    const { bavail, bsize } = statfsSync(this.path);
    const quotaBytes = this.quotaMiB * 1024 * 1024;
    const freePages = reusableBytes(this.db);
    return { mainBytes, walBytes, reusableBytes: freePages, quotaBytes, highWater: mainBytes - freePages + walBytes >= quotaBytes * 0.9 ||
      bavail * bsize < Math.min(quotaBytes / 10, 64 * 1024 * 1024) };
  }

  page(journalId: string, after: string, limit = 128) {
    counter(after);
    integer(limit, 1, 1000, "page size");
    const bounds = this.bounds(), cursor = BigInt(after);
    if (journalId !== this.journalId || cursor > BigInt(bounds.last) || cursor + 1n < BigInt(bounds.first))
      throw Error("HISTORY_GAP");
    const entries: Array<{ eventSeq: string; event: Recorded }> = [];
    let bytes = 0;
    for (const row of this.db.prepare("SELECT CAST(seq AS TEXT) AS seq, payload FROM events WHERE events.seq > ? ORDER BY events.seq LIMIT ?").iterate(cursor, limit)) {
      if (BigInt(String(row.seq)) !== cursor + BigInt(entries.length) + 1n) throw Error("HISTORY_GAP");
      const entry = { eventSeq: String(row.seq), event: JSON.parse(String(row.payload)) };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > 2 * 1024 * 1024 - 1024) break;
      entries.push(entry);
    }
    return { ...bounds, entries };
  }
  close(clean = true) {
    try { if (clean) this.db.exec("DELETE FROM session"); } finally { this.db.close(); this.lock.close(); }
  }
}

export interface Recorded { kind: string; segment?: { searchId: string }; bootId?: string; utcMs: number; [key: string]: unknown }
export type Bounds = ReturnType<JournalDb["bounds"]>;
export type Page = ReturnType<JournalDb["page"]>;
