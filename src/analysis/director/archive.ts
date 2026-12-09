import { statSync, statfsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { counter, digest, integer } from "../contracts.js";

export interface Incoming {
  workerId: string;
  journalId: string;
  eventSeq: string;
  event: { kind: string; [key: string]: unknown };
}
export type Binding = {
  gameIdentity: string;
  selectionEpoch: number;
  mainlineRevision: number;
  authorityRootId: number;
  positionKey: string;
  authorityEligibleAt: number;
  delayMs: number;
};

// Owned exclusively by the coordinator thread, on director-local storage. Never open the broadcaster's store here.
export class ShadowArchive {
  private readonly lock: DatabaseSync;
  private readonly db!: DatabaseSync;
  constructor(
    private readonly path: string,
    coordinatorId: string,
    private readonly quotaMiB = 20480,
  ) {
    integer(quotaMiB, 1, 1024 * 1024, "archive quota MiB");
    this.lock = new DatabaseSync(path + ".lock");
    try {
      this.lock.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner(id INTEGER)");
      this.db = new DatabaseSync(path);
      const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
      if (version !== 0 && version !== 1) throw Error("UNSUPPORTED_ARCHIVE");
      // A misconfigured path must never migrate an existing broadcast database or worker journal.
      if (
        (!version && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) ||
        (version === 1 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='shadow_owner'").get())
      )
        throw Error("WRONG_ARCHIVE");
      const pageSize = Number(this.db.prepare("PRAGMA page_size").get()!.page_size);
      this.db.exec("PRAGMA max_page_count=" + Math.floor((quotaMiB * 1024 * 1024) / pageSize));
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS shadow_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1), deployment TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS streams(worker TEXT, journal TEXT, cursor TEXT NOT NULL, PRIMARY KEY(worker,journal));
        CREATE TABLE IF NOT EXISTS observations(worker TEXT, journal TEXT, seq TEXT, receipt INTEGER NOT NULL,
          payload TEXT NOT NULL, fingerprint TEXT NOT NULL, search TEXT, position_key TEXT, profile TEXT,
          PRIMARY KEY(worker,journal,seq));
        CREATE INDEX IF NOT EXISTS observations_root ON observations(position_key,profile,search);
        CREATE INDEX IF NOT EXISTS observations_reservation ON observations(worker,journal,json_extract(payload,'$.dispatchId'))
          WHERE json_extract(payload,'$.kind')='dispatch-reserved';
        CREATE INDEX IF NOT EXISTS observations_demand_revision ON observations(worker,journal,json_extract(payload,'$.revision'))
          WHERE json_extract(payload,'$.kind')='demands';
        CREATE TABLE IF NOT EXISTS bindings(epoch INTEGER, root INTEGER, payload TEXT NOT NULL, PRIMARY KEY(epoch,root));
        CREATE TABLE IF NOT EXISTS gaps(worker TEXT, journal TEXT, cursor TEXT, reason TEXT, observed INTEGER,
          details TEXT NOT NULL, PRIMARY KEY(worker,journal,cursor,reason));
        PRAGMA user_version=1;`);
      this.db.prepare("INSERT OR IGNORE INTO shadow_owner VALUES(1,?)").run(coordinatorId);
      if (this.db.prepare("SELECT deployment FROM shadow_owner").get()!.deployment !== coordinatorId)
        throw Error("WRONG_DEPLOYMENT");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db?.close();
      this.lock.close();
      throw e;
    }
  }
  cursor(worker: string, journal: string) {
    return String(
      this.db.prepare("SELECT cursor FROM streams WHERE worker=? AND journal=?").get(worker, journal)?.cursor ?? "0",
    );
  }
  gap(worker: string, journal: string, reason: string, details: object) {
    this.db
      .prepare("INSERT OR IGNORE INTO gaps VALUES(?,?,?,?,?,?)")
      .run(worker, journal, this.cursor(worker, journal), reason, Date.now(), JSON.stringify(details));
  }
  reconcile(worker: string, journal: string, bounds: { first: string; last: string }, ack: string) {
    const cursor = BigInt(this.cursor(worker, journal));
    if (
      BigInt(counter(bounds.last)) < cursor ||
      BigInt(counter(ack)) > cursor ||
      BigInt(counter(bounds.first)) > cursor + 1n
    ) {
      this.gap(worker, journal, "incompatible-cursor", { ...bounds, ack });
      throw Error("HISTORY_GAP");
    }
  }
  bind(binding: Binding) {
    const encoded = JSON.stringify(binding);
    this.db
      .prepare("INSERT OR IGNORE INTO bindings VALUES(?,?,?)")
      .run(binding.selectionEpoch, binding.authorityRootId, encoded);
    if (
      this.db
        .prepare("SELECT payload FROM bindings WHERE epoch=? AND root=?")
        .get(binding.selectionEpoch, binding.authorityRootId)?.payload !== encoded
    )
      throw Error("AUTHORITY_BINDING_CONFLICT");
  }
  ingest(worker: string, journal: string, rows: { entry: Incoming; receipt: number }[]) {
    if (this.pressured()) throw Error("ARCHIVE_PRESSURE");
    if (rows.length > 128) throw Error("BATCH_LIMIT");
    let cursor = BigInt(this.cursor(worker, journal));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { entry, receipt } of rows) {
        if (
          entry.workerId !== worker ||
          entry.journalId !== journal ||
          !entry.event ||
          typeof entry.event.kind !== "string" ||
          !Number.isSafeInteger(receipt)
        )
          throw Error("INVALID_EVENT");
        const seq = BigInt(counter(entry.eventSeq)),
          hash = digest([entry.event]);
        if (seq <= cursor) {
          const old = this.db
            .prepare("SELECT fingerprint FROM observations WHERE worker=? AND journal=? AND seq=?")
            .get(worker, journal, entry.eventSeq);
          if (old?.fingerprint !== hash) throw Error("EVENT_CONFLICT");
          continue;
        }
        if (seq !== cursor + 1n) throw Error("HISTORY_GAP");
        const seg = entry.event.segment as Record<string, unknown> | undefined;
        const field = (k: string) => (typeof seg?.[k] === "string" ? (seg[k] as string) : null);
        this.db
          .prepare("INSERT INTO observations VALUES(?,?,?,?,?,?,?,?,?)")
          .run(
            worker,
            journal,
            entry.eventSeq,
            receipt,
            JSON.stringify(entry.event),
            hash,
            field("searchId"),
            field("positionKey"),
            field("analysisProfileId"),
          );
        cursor = seq;
      }
      this.db.prepare("INSERT OR REPLACE INTO streams VALUES(?,?,?)").run(worker, journal, cursor.toString());
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* storage may already have rolled back */
      }
      const reason = (e as Error).message;
      if (!["INVALID_EVENT", "EVENT_CONFLICT", "HISTORY_GAP", "Invalid counter"].includes(reason))
        throw Error("RECORDING_FAILED");
      this.gap(worker, journal, reason, { first: rows[0]?.entry.eventSeq, last: rows.at(-1)?.entry.eventSeq });
      throw e;
    }
    return cursor.toString();
  }
  // Historical membership only. Release eligibility, expiry, delay and HOLD are separate publication checks.
  localLineage(worker: string, journal: string, seq: string, membershipRevision: string) {
    const line = this.db.prepare("SELECT payload,receipt FROM observations WHERE worker=? AND journal=? AND seq=?")
      .get(worker, journal, counter(seq));
    if (!line) return;
    const event = JSON.parse(String(line.payload));
    if (event.kind !== "line" || typeof event.dispatchId !== "string" || !event.segment) return;
    const reservation = this.db.prepare(`SELECT payload FROM observations WHERE worker=? AND journal=?
      AND json_extract(payload,'$.kind')='dispatch-reserved' AND json_extract(payload,'$.dispatchId')=?`)
      .get(worker, journal, event.dispatchId);
    if (!reservation) return;
    const dispatch = JSON.parse(String(reservation.payload)), segment = event.segment;
    if (dispatch.jobId !== segment.jobId || dispatch.multiPv !== segment.multiPv ||
        dispatch.fence !== event.fence || dispatch.demandSetRevision !== event.demandSetRevision) return;
    const query = this.db.prepare(`SELECT payload FROM observations WHERE worker=? AND journal=?
      AND json_extract(payload,'$.kind')='demands' AND json_extract(payload,'$.revision')=?`);
    const membership = (revision: string) => {
      const record = query.get(worker, journal, revision);
      if (!record) return;
      const set = JSON.parse(String(record.payload));
      if (revision === dispatch.demandSetRevision && set.fence !== dispatch.fence) return;
      return set.desired.demands.filter((d: { jobId:string; binding:string; position:{positionKey:string} }) =>
        d.jobId === segment.jobId && d.binding === segment.binding && d.position.positionKey === segment.positionKey);
    };
    const original = membership(dispatch.demandSetRevision), requested = membership(counter(membershipRevision));
    if (!original || !requested) return;
    return {firstReceipt:Number(line.receipt), dispatchId:event.dispatchId, originRevision:dispatch.demandSetRevision,
      origin:original.filter((d:{id:string})=>dispatch.demandIds.includes(d.id)), membershipRevision, members:requested};
  }
  pressured() {
    const fileBytes = statSync(this.path).size + (statSync(this.path + "-wal", { throwIfNoEntry: false })?.size ?? 0);
    const disk = statfsSync(this.path);
    const quota = this.quotaMiB * 1024 * 1024;
    return fileBytes >= quota * 0.9 || disk.bavail * disk.bsize < Math.min(quota / 10, 64 * 1024 * 1024);
  }
  close() {
    try {
      this.db.close();
    } finally {
      this.lock.close();
    }
  }
}
