import { statSync, statfsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { generationRepair, repairMarker } from "../generation-repair.js";
import { counter, digest, integer } from "../contracts.js";
import { reusableBytes, runRetention, type RawRetention } from "../scheduled-retention.js";
import { retireCentralRawCycle } from "./raw-archive.js";
import { lockShadowArchive } from "./archive-lock.js";
import { recoveryPageSize, type ProjectionEvidence } from "./projection-recovery.js";

import {sceneProjectionId,type ScalarTarget,type SceneProjection} from "./scene-projection.js";
import {createLocalIndex,indexLocalLine,localReference,type LocalRead} from "./local-results.js";
import {exactSample} from "../local-queue.js";
import type {EngineEvent} from "../engine.js";
import {alternativesId, type LocalAlternativesProjection, type DeepSource, projectionId, type DeepProjection, type Disposition} from "./projection.js";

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
    private readonly coordinatorId: string,
    private readonly quotaMiB = 20480,
    private readonly deep?: {workerId:string; journalId:string; analysisProfileId:string},
  ) {
    integer(quotaMiB, 1, 1024 * 1024, "archive quota MiB");
    this.lock = lockShadowArchive(path);
    try {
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
        CREATE INDEX IF NOT EXISTS observations_assignment ON observations(worker,journal,json_extract(payload,'$.revision'))
          WHERE json_extract(payload,'$.kind')='assign';
        CREATE TABLE IF NOT EXISTS binding_history(epoch INTEGER,root INTEGER,witness TEXT NOT NULL,PRIMARY KEY(epoch,root));
        CREATE INDEX IF NOT EXISTS bindings_position ON bindings(epoch,json_extract(payload,'$.positionKey'),root);
        CREATE TABLE IF NOT EXISTS deep_retained(worker TEXT,journal TEXT,profile TEXT,scope TEXT,position_key TEXT,
          depth INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(worker,journal,profile,scope,position_key));
        CREATE TABLE IF NOT EXISTS analysis_projection_outbox(id TEXT PRIMARY KEY, worker TEXT NOT NULL, journal TEXT NOT NULL,
          profile TEXT NOT NULL, epoch INTEGER NOT NULL, root INTEGER NOT NULL, bucket INTEGER NOT NULL, eligible INTEGER NOT NULL,
          payload TEXT NOT NULL, dispatched INTEGER NOT NULL DEFAULT 0, disposition TEXT CHECK(disposition IN ('accepted','superseded')),
          UNIQUE(worker,journal,profile,epoch,root,bucket));
        CREATE INDEX IF NOT EXISTS projection_due ON analysis_projection_outbox(eligible) WHERE disposition IS NULL;
        CREATE TABLE IF NOT EXISTS local_projection_sources(worker TEXT,journal TEXT,base_profile TEXT,alternatives TEXT NOT NULL,
          PRIMARY KEY(worker,journal,base_profile));
        CREATE TABLE IF NOT EXISTS scene_outbox(id TEXT PRIMARY KEY, worker TEXT NOT NULL,journal TEXT NOT NULL,
          demand TEXT NOT NULL,scope TEXT NOT NULL,profile TEXT NOT NULL,bucket INTEGER NOT NULL,eligible INTEGER NOT NULL,
          depth INTEGER NOT NULL,payload TEXT NOT NULL,dispatched INTEGER NOT NULL DEFAULT 0,disposition TEXT,
          UNIQUE(worker,journal,demand,scope,profile,bucket));
        CREATE INDEX IF NOT EXISTS scene_due ON scene_outbox(worker,journal,eligible) WHERE disposition IS NULL;
        CREATE TABLE IF NOT EXISTS projection_delivery_evidence(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
          payload TEXT NOT NULL, disposition TEXT CHECK(disposition IN ('accepted','superseded')));
        CREATE INDEX IF NOT EXISTS delivery_evidence_due ON projection_delivery_evidence(json_extract(payload,'$.eligibleAt'))
          WHERE disposition IS NULL;
        CREATE TABLE IF NOT EXISTS journal_repairs(worker TEXT NOT NULL, journal TEXT NOT NULL, previous TEXT NOT NULL,
          incident TEXT NOT NULL, payload TEXT NOT NULL, adopted INTEGER,
          PRIMARY KEY(worker,journal), UNIQUE(worker,previous), UNIQUE(worker,incident));
        CREATE TABLE IF NOT EXISTS gaps(worker TEXT, journal TEXT, cursor TEXT, reason TEXT, observed INTEGER,
          details TEXT NOT NULL, PRIMARY KEY(worker,journal,cursor,reason));
        PRAGMA user_version=1;`);
      createLocalIndex(this.db);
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
  authorizeGeneration(value: unknown) {
    const r = generationRepair(value);
    const payload = JSON.stringify(r);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT payload FROM journal_repairs WHERE worker=? AND journal=?").get(r.workerId,r.journalId);
      if (existing) {
        if (existing.payload !== payload) throw Error("GENERATION_REPAIR_CONFLICT");
      } else {
        const pending = this.db.prepare("SELECT 1 FROM journal_repairs WHERE worker=? AND adopted IS NULL").get(r.workerId);
        if (pending || this.cursor(r.workerId,r.previousJournalId) !== r.expectedDirectorCursor ||
            this.db.prepare("SELECT 1 FROM streams WHERE worker=? AND journal=?").get(r.workerId,r.journalId))
          throw Error("GENERATION_REPAIR_CONFLICT");
        this.db.prepare("INSERT INTO journal_repairs VALUES(?,?,?,?,?,NULL)")
          .run(r.workerId,r.journalId,r.previousJournalId,r.incidentId,payload);
      }
      this.db.exec("COMMIT");
      return { workerId:r.workerId, journalId:r.journalId, duplicate:!!existing };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  reconcile(worker: string, journal: string, bounds: { first: string; last: string }, ack: string, repaired = false) {
    const cursor = BigInt(this.cursor(worker, journal));
    const approval = this.db.prepare("SELECT adopted FROM journal_repairs WHERE worker=? AND journal=?").get(worker,journal);
    const replaced = this.db.prepare("SELECT 1 FROM journal_repairs WHERE worker=? AND previous=?").get(worker,journal);
    const other = this.db.prepare("SELECT 1 FROM streams WHERE worker=? AND journal<>? LIMIT 1").get(worker,journal);
    if (replaced || (repaired !== !!approval) || (cursor === 0n && other && !approval)) {
      this.gap(worker,journal,"unauthorized-journal-generation",{ ...bounds, ack });
      throw Error("HISTORY_GAP");
    }
    if (
      BigInt(counter(bounds.last)) < cursor ||
      BigInt(counter(ack)) > cursor ||
      BigInt(counter(bounds.first)) > cursor + 1n
    ) {
      this.gap(worker, journal, "incompatible-cursor", { ...bounds, ack });
      throw Error("HISTORY_GAP");
    }
    return approval?.adopted === null;
  }
  bind(binding: Binding, witness?:string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
      if (witness) {
        this.db.prepare("INSERT OR IGNORE INTO binding_history VALUES(?,?,?)").run(binding.selectionEpoch,binding.authorityRootId,witness);
        if (this.db.prepare("SELECT witness FROM binding_history WHERE epoch=? AND root=?").get(binding.selectionEpoch,binding.authorityRootId)?.witness !== witness)
          throw Error("AUTHORITY_BINDING_CONFLICT");
      }
      if (this.deep && witness) {
        const {workerId,journalId,analysisProfileId}=this.deep;
        const saved=this.db.prepare(`SELECT payload FROM deep_retained WHERE worker=? AND journal=? AND profile=? AND scope=? AND position_key=?`)
          .get(workerId,journalId,analysisProfileId,digest([binding.gameIdentity,binding.selectionEpoch,binding.mainlineRevision]),binding.positionKey);
        if (saved) {
          const prior:DeepProjection=JSON.parse(String(saved.payload));
          if (prior.witness===witness && binding.authorityRootId>prior.binding.authorityRootId)
            this.queueProjection({...prior,binding,id:projectionId(workerId,journalId,prior.seq,binding,analysisProfileId),
              eligibleAt:Math.max(binding.authorityEligibleAt,prior.firstReceipt+binding.delayMs)});
        }
      }
      this.db.exec("COMMIT");
    } catch(e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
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
        if (seq === 1n) this.adoptGeneration(worker,journal,entry.event,hash,receipt);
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
        if (worker === this.deep?.workerId && journal === this.deep.journalId)
          this.enqueueDeep(entry, receipt, this.deep.analysisProfileId);
        this.indexLocal(entry,receipt);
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
  private adoptGeneration(worker: string, journal: string, event: Incoming["event"], hash: string, receipt: number) {
    const approval = this.db.prepare("SELECT previous,payload,adopted FROM journal_repairs WHERE worker=? AND journal=?")
      .get(worker,journal);
    if (!approval && event.reason !== "journal-generation-repair") return;
    if (!approval || approval.adopted !== null) throw Error("HISTORY_GAP");
    const r = generationRepair(JSON.parse(String(approval.payload)));
    if (hash !== digest([repairMarker(r)]) || this.cursor(worker,r.previousJournalId) !== r.expectedDirectorCursor)
      throw Error("HISTORY_GAP");
    this.db.prepare("UPDATE journal_repairs SET adopted=? WHERE worker=? AND journal=?").run(receipt,worker,journal);
    this.db.prepare("INSERT INTO gaps VALUES(?,?,?,?,?,?)")
      .run(worker,r.previousJournalId,r.expectedDirectorCursor,"journal-generation-repair",receipt,JSON.stringify(r));
  }
  private indexLocal(entry:Incoming,receipt:number) {
    indexLocalLine(this.db,entry,receipt,()=>typeof entry.event.demandSetRevision==="string" &&
      !!this.localLineage(entry.workerId,entry.journalId,entry.eventSeq,entry.event.demandSetRevision)?.origin.length);
  }
  // Explicit offline migration. Commit the page and checkpoint together. Never
  // re-ingest an observation or reset a worker ACK, first receipt or broadcast outbox.
  backfillLocalPage(limit=128) {
    integer(limit,1,128,"migration page size");
    if (this.pressured()) throw Error("ARCHIVE_PRESSURE");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows=this.db.prepare(`SELECT worker,journal,seq,payload,receipt FROM observations
        WHERE (worker,journal,seq)>(SELECT worker,journal,seq FROM local_index_checkpoint WHERE singleton=1)
        ORDER BY worker,journal,seq LIMIT ?`).all(limit);
      for (const row of rows) this.indexLocal({workerId:String(row.worker),journalId:String(row.journal),
        eventSeq:String(row.seq),event:JSON.parse(String(row.payload))},Number(row.receipt));
      const last=rows.at(-1);
      if (last) this.db.prepare("UPDATE local_index_checkpoint SET worker=?,journal=?,seq=? WHERE singleton=1").run(last.worker,last.journal,last.seq);
      this.db.exec("COMMIT");
      return rows.length;
    } catch(e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private enqueueDeep(entry: Incoming, firstReceipt:number, profile:string) {
    const e = entry.event;
    if (e.kind !== "line" || e.diagnostic || typeof e.assignmentRevision !== "string" || typeof e.fence !== "string") return;
    const line = e as unknown as Extract<EngineEvent,{kind:"line"}>, seg = line.segment;
    if (!seg || seg.jobId !== "deep" || seg.multiPv !== 1 || seg.analysisProfileId !== profile ||
        !seg.engineGeneration || !seg.searchId) return;
    const sample = exactSample(line);
    if (!sample) return;
    const assignment = this.db.prepare(`SELECT payload FROM observations WHERE worker=? AND journal=?
      AND json_extract(payload,'$.kind')='assign' AND json_extract(payload,'$.revision')=?`)
      .get(entry.workerId,entry.journalId,e.assignmentRevision);
    if (!assignment) return;
    const {desired:d,fence} = JSON.parse(String(assignment.payload));
    if (fence !== e.fence || d?.role !== "deep" || d.state !== "running" || d.analysisProfileId !== profile ||
        d.position?.positionKey !== seg.positionKey || digest([d.gameIdentity,d.selectionEpoch,d.mainlineRevision]) !== seg.binding) return;
    const origin = this.db.prepare("SELECT payload FROM bindings WHERE epoch=? AND root=?").get(d.selectionEpoch,d.authorityRootId);
    if (!origin) return;
    const original:Binding = JSON.parse(String(origin.payload));
    if (original.gameIdentity !== d.gameIdentity || original.mainlineRevision !== d.mainlineRevision ||
        original.positionKey !== seg.positionKey) return;
    const latest = this.db.prepare(`SELECT payload FROM bindings WHERE epoch=? AND json_extract(payload,'$.positionKey')=?
      AND root>=? AND json_extract(payload,'$.mainlineRevision')=? AND json_extract(payload,'$.gameIdentity')=?
      ORDER BY root DESC LIMIT 1`).get(d.selectionEpoch,seg.positionKey,d.authorityRootId,d.mainlineRevision,d.gameIdentity)!;
    const binding:Binding = JSON.parse(String(latest.payload));
    const witness=this.db.prepare("SELECT witness FROM binding_history WHERE epoch=? AND root=?").get(binding.selectionEpoch,binding.authorityRootId)?.witness;
    if (typeof witness !== "string") return;
    const {workerId:worker,journalId:journal,eventSeq:seq} = entry;
    const eligibleAt = Math.max(binding.authorityEligibleAt,firstReceipt + binding.delayMs);
    const item:DeepProjection = {id:projectionId(worker,journal,seq,binding,profile),worker,journal,seq,binding,profile,witness,
      generation:seg.engineGeneration,search:seg.searchId,firstReceipt,eligibleAt,row:sample.row};
    this.db.prepare(`INSERT INTO deep_retained VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(worker,journal,profile,scope,position_key) DO UPDATE SET depth=excluded.depth,payload=excluded.payload
      WHERE excluded.depth>=deep_retained.depth`).run(worker,journal,profile,seg.binding,seg.positionKey,item.row.depth,JSON.stringify(item));
    this.queueProjection(item);
  }
  // Both the recorder's slot snapshot and the director's independent validated root
  // must agree with the archived demand before an immutable set can be staged.
  rememberLocalSource(source:DeepSource, base:string) {
    this.db.prepare("INSERT OR IGNORE INTO local_projection_sources VALUES(?,?,?,?)").run(source.worker,source.journal,base,source.profile);
    if (this.knownLocalSource(source.worker,source.journal,base)?.profile!==source.profile) throw Error("WORKER_IDENTITY");
  }
  knownLocalSource(worker:string,journal:string,base:string):DeepSource|undefined {
    const row=this.db.prepare("SELECT alternatives FROM local_projection_sources WHERE worker=? AND journal=? AND base_profile=?")
      .get(worker,journal,base);
    return row && {worker,journal,profile:String(row.alternatives)};
  }
  stageAlternatives(q:LocalRead, b:Binding) {
    if (q.purpose!=="live-alternatives" || q.sceneId!==undefined || q.positionKey!==b.positionKey ||
        q.authority.gameIdentity!==b.gameIdentity || q.authority.selectionEpoch!==b.selectionEpoch ||
        q.authority.mainlineRevision!==b.mainlineRevision || q.authority.authorityRootId!==b.authorityRootId) return;
    const anchor=this.db.prepare("SELECT b.payload,h.witness FROM bindings b JOIN binding_history h USING(epoch,root) WHERE epoch=? AND root=?")
      .get(b.selectionEpoch,b.authorityRootId);
    if (!anchor || JSON.stringify(b)!==anchor.payload) return;
    const result=this.localResult(q);
    if (!result?.sample.set) return;
    const {sample,lineage,seq}=result, {segment,row}=sample, firstReceipt=lineage.firstReceipt;
    const item:LocalAlternativesProjection={kind:"local-live-alternatives",id:"",worker:q.worker,journal:q.journal,
      seq,binding:b,profile:segment.analysisProfileId,witness:String(anchor.witness),generation:segment.engineGeneration,
      search:segment.searchId,firstReceipt,eligibleAt:Math.max(b.authorityEligibleAt,firstReceipt+b.delayMs),
      row,set:result.sample.set,demand:q.demandId,revision:q.revision,originRevision:lineage.originRevision,
      originDemands:lineage.origin.map((r:{id:string})=>r.id),dispatch:lineage.dispatchId,job:segment.jobId,boot:q.boot,fence:q.fence};
    item.id=alternativesId(item);
    this.queueProjection(item);
  }
  stageScene(slot:Pick<LocalRead,"node"|"worker"|"journal"|"boot"|"fence"|"revision"|"workerNow"|"receivedThrough">, target:ScalarTarget) {
    const {d,scope,archive,binding,witness,frame,move}=target;
    const result=this.localResult({...slot,authority:binding,purpose:d.purpose,sceneId:d.sceneId,
      positionKey:binding.positionKey,demandId:d.id});
    if (!result || !d.sceneId || d.multiPv!==1) return;
    const {sample,lineage,seq}=result, {segment,row}=sample;
    const item:SceneProjection={kind:"local-scene-score",id:"",worker:slot.worker,journal:slot.journal,seq,binding,
      profile:segment.analysisProfileId,witness,generation:segment.engineGeneration,search:segment.searchId,
      firstReceipt:lineage.firstReceipt,eligibleAt:Math.max(binding.authorityEligibleAt,lineage.firstReceipt+binding.delayMs),
      row,demand:d.id,revision:slot.revision,originRevision:lineage.originRevision,originDemands:lineage.origin.map((o:{id:string})=>o.id),
      dispatch:lineage.dispatchId,job:segment.jobId,boot:slot.boot,fence:slot.fence,scope,archive,frame,move,scene:d.sceneId,purpose:d.purpose};
    item.id=sceneProjectionId(item);
    this.db.prepare(`INSERT INTO scene_outbox VALUES(?,?,?,?,?,?,?,?,?,?,0,NULL)
      ON CONFLICT(worker,journal,demand,scope,profile,bucket) DO UPDATE SET
      id=excluded.id,eligible=excluded.eligible,depth=excluded.depth,payload=excluded.payload,dispatched=0,disposition=NULL
      WHERE (dispatched=0 AND excluded.depth>=depth) OR (disposition IS NOT NULL AND id<>excluded.id AND
        (disposition='superseded' OR json_extract(payload,'$.revision')<>json_extract(excluded.payload,'$.revision')
         OR json_extract(payload,'$.fence')<>json_extract(excluded.payload,'$.fence')))`).run(item.id,item.worker,item.journal,item.demand,item.scope,item.profile,
        Math.floor(item.firstReceipt/500),item.eligibleAt,row.depth,JSON.stringify(item));
  }
  dueScenes(now:number,source:DeepSource,scalarProfile:string):SceneProjection[] {
    const items:SceneProjection[]=this.db.prepare(`SELECT payload FROM scene_outbox WHERE worker=? AND journal=? AND profile IN (?,?)
      AND disposition IS NULL AND eligible<=? ORDER BY eligible,rowid LIMIT 8`).all(source.worker,source.journal,source.profile,scalarProfile,now)
      .map(r=>JSON.parse(String(r.payload)));
    this.retainDeliveries(items);
    if(items.length)this.db.prepare("UPDATE scene_outbox SET dispatched=1 WHERE dispatched=0 AND id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(items.map(i=>i.id)));
    return items;
  }
  private queueProjection(item:DeepProjection) {
    const {worker,journal,profile,binding,eligibleAt,firstReceipt}=item;
    // Preserve every observation above. Only the feed copy is rate-limited per binding.
    this.db.prepare(`INSERT INTO analysis_projection_outbox VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
      ON CONFLICT(worker,journal,profile,epoch,root,bucket) DO UPDATE SET
        id=excluded.id,eligible=excluded.eligible,payload=excluded.payload,dispatched=0,disposition=NULL
      WHERE (dispatched=0 AND json_extract(excluded.payload,'$.row.depth')>=json_extract(payload,'$.row.depth')) OR
        (disposition IS NOT NULL AND id<>excluded.id AND json_extract(excluded.payload,'$.kind')='local-live-alternatives' AND
          (json_extract(payload,'$.revision')<>json_extract(excluded.payload,'$.revision') OR
           json_extract(payload,'$.fence')<>json_extract(excluded.payload,'$.fence')))`)
      .run(item.id,worker,journal,profile,binding.selectionEpoch,binding.authorityRootId,Math.floor(firstReceipt/500),
        eligibleAt,JSON.stringify(item));
  }
  dueProjections(now:number): DeepProjection[] {
    return this.deep ? this.pending(now,{worker:this.deep.workerId,journal:this.deep.journalId,profile:this.deep.analysisProfileId}) : [];
  }
  dueAlternatives(now:number,source:DeepSource):LocalAlternativesProjection[] {
    return this.pending(now,source) as LocalAlternativesProjection[];
  }
  private pending(now:number,source:DeepSource):DeepProjection[] {
    // Freeze these exact IDs before posting them across threads. Later observations may
    // improve an unsent bucket, but cannot replace a message awaiting its commit receipt.
    const items:DeepProjection[]=this.db.prepare(`SELECT payload FROM analysis_projection_outbox WHERE disposition IS NULL AND eligible<=?
      AND worker=? AND journal=? AND profile=? ORDER BY eligible,rowid LIMIT 8`)
      .all(now,source.worker,source.journal,source.profile).map(r=>JSON.parse(String(r.payload)));
    this.retainDeliveries(items);
    if (items.length) this.db.prepare(`UPDATE analysis_projection_outbox SET dispatched=1
      WHERE dispatched=0 AND id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(items.map(item=>item.id)));
    return items;
  }
  settleProjection(id:string, disposition:Disposition) {
    if (disposition!=="accepted" && disposition!=="superseded") throw Error("INVALID_DISPOSITION");
    this.db.prepare("UPDATE projection_delivery_evidence SET disposition=? WHERE id=?").run(disposition,id);
    this.db.prepare("UPDATE scene_outbox SET disposition=? WHERE id=? AND disposition IS NULL").run(disposition,id);
    this.db.prepare("UPDATE analysis_projection_outbox SET disposition=? WHERE id=? AND disposition IS NULL").run(disposition,id);
  }
  private retainDeliveries(items:import("./projection.js").ShadowProjection[]) {
    // Before any send: later coalescing may replace the outbox bucket, but never its
    // immutable delivery evidence. A crash before sending leaves a harmless pending row.
    for (const item of items) {
      const payload=JSON.stringify(item), fingerprint=digest([item]);
      this.db.prepare("INSERT OR IGNORE INTO projection_delivery_evidence VALUES(?,?,?,NULL)").run(item.id,fingerprint,payload);
      if (this.db.prepare("SELECT fingerprint FROM projection_delivery_evidence WHERE id=?").get(item.id)?.fingerprint!==fingerprint)
        throw Error("PROJECTION_CONFLICT");
    }
  }
  private delivery(id:string) {
    const row=this.db.prepare(`SELECT payload,disposition,fingerprint FROM projection_delivery_evidence WHERE id=?
      UNION ALL SELECT payload,disposition,NULL FROM analysis_projection_outbox WHERE id=?
      UNION ALL SELECT payload,disposition,NULL FROM scene_outbox WHERE id=? LIMIT 1`).get(id,id,id);
    if (!row) return;
    const item=JSON.parse(String(row.payload)) as import("./projection.js").ShadowProjection;
    if(item.id!==id || (row.fingerprint!==null && row.fingerprint!==digest([item])))
      this.projectionRecoveryGap("PROJECTION_EVIDENCE_CONFLICT",{id});
    return {item,fingerprint:digest([item]),disposition:row.disposition as Disposition|null};
  }
  projectionEvidence(after:string):ProjectionEvidence[] {
    // Also lazily include pre-migration outboxes, without an unbounded startup copy.
    return this.db.prepare(`SELECT id FROM projection_delivery_evidence WHERE id>?
      UNION SELECT id FROM analysis_projection_outbox WHERE id>? AND (dispatched=1 OR disposition IS NOT NULL)
      UNION SELECT id FROM scene_outbox WHERE id>? AND (dispatched=1 OR disposition IS NOT NULL) ORDER BY id LIMIT ?`)
      .all(after,after,after,recoveryPageSize).map(r=>{
        const d=this.delivery(String(r.id))!;
        // Freeze old-version evidence before allowing another recorder callback to
        // coalesce its bucket while the broadcaster checks this page.
        this.retainDeliveries([d.item]);
        if(d.disposition)this.settleProjection(d.item.id,d.disposition);
        return {id:String(r.id),fingerprint:d.fingerprint,disposition:d.disposition};
      });
  }
  projectionRecoveryGap(reason:string, details:object):never {
    this.gap("director","broadcast",reason,details);
    throw Error(reason);
  }
  reconcileProjectionEvidence(expected:ProjectionEvidence[], receipts:ProjectionEvidence[]) {
    if (expected.length>recoveryPageSize || receipts.length!==expected.length) throw Error("INVALID_PROJECTION_RECOVERY");
    for (let i=0;i<expected.length;i++) {
      const e=expected[i],r=receipts[i],d=this.delivery(e.id);
      if (!d || r.id!==e.id || r.fingerprint!==e.fingerprint || d.fingerprint!==e.fingerprint)
        this.projectionRecoveryGap("PROJECTION_EVIDENCE_CONFLICT",{id:e.id});
      if (r.disposition) this.settleProjection(e.id,r.disposition);
      else if (e.disposition==="accepted") {
        // Restored broadcaster lost a settled receipt. Retry the exact envelope through
        // all ordinary release gates; never change its first receipt or eligibility.
        this.retainDeliveries([d.item]);
        this.db.prepare("UPDATE projection_delivery_evidence SET disposition=NULL WHERE id=?").run(e.id);
        // The bucket may now hold newer evidence. Delivery recovery drains the ledger too.
        this.db.prepare("UPDATE analysis_projection_outbox SET disposition=NULL,dispatched=1 WHERE id=?").run(e.id);
        this.db.prepare("UPDATE scene_outbox SET disposition=NULL,dispatched=1 WHERE id=?").run(e.id);
      }
    }
  }
  reconcileProjectionReceipts(receipts:ProjectionEvidence[]) {
    if (receipts.length>recoveryPageSize) throw Error("INVALID_PROJECTION_RECOVERY");
    for (const r of receipts) {
      const d=this.delivery(r.id);
      if (!d) this.projectionRecoveryGap("PROJECTION_EVIDENCE_MISSING",{id:r.id});
      if (d.fingerprint!==r.fingerprint || !r.disposition)
        this.projectionRecoveryGap("PROJECTION_EVIDENCE_CONFLICT",{id:r.id});
      this.retainDeliveries([d.item]);
      this.settleProjection(r.id,r.disposition);
    }
  }
  dueRecoveredProjections(now:number,sources:DeepSource[]):import("./projection.js").ShadowProjection[] {
    return this.db.prepare(`SELECT payload FROM projection_delivery_evidence WHERE disposition IS NULL
      AND json_extract(payload,'$.eligibleAt')<=? AND EXISTS (SELECT 1 FROM json_each(?) s
        WHERE json_extract(s.value,'$.worker')=json_extract(payload,'$.worker')
          AND json_extract(s.value,'$.journal')=json_extract(payload,'$.journal')
          AND json_extract(s.value,'$.profile')=json_extract(payload,'$.profile'))
      ORDER BY rowid LIMIT 8`).all(now,JSON.stringify(sources)).map(r=>JSON.parse(String(r.payload)));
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
    const original = membership(dispatch.demandSetRevision);
    const requested = counter(membershipRevision) === dispatch.demandSetRevision ? original : membership(membershipRevision);
    if (!original || !requested) return;
    return {firstReceipt:Number(line.receipt), dispatchId:event.dispatchId, originRevision:dispatch.demandSetRevision,
      origin:original.filter((d:{id:string})=>dispatch.demandIds.includes(d.id)), membershipRevision, members:requested};
  }
  // Historical cache only. Caller supplies a current authenticated slot snapshot and
  // an independently derived full-history key. Never use this as a release decision.
  localResult(q: LocalRead) {
    const ref=localReference(this.db,q);
    if (!ref) return;
    const lineage=this.localLineage(q.worker,q.journal,ref.seq,q.revision);
    if (!lineage?.origin.length || !lineage.members.some((d:{id:string})=>d.id===q.demandId)) return;
    const row=this.db.prepare("SELECT payload FROM observations WHERE worker=? AND journal=? AND seq=?").get(q.worker,q.journal,ref.seq)!;
    const event=JSON.parse(String(row.payload)) as Extract<EngineEvent,{kind:"line"}>;
    const sample=ref.kind==="scalar"?exactSample(event):event.coherentObservedSet &&
      {segment:event.segment,row:event.coherentObservedSet.rows[0],set:event.coherentObservedSet};
    if (sample) return {worker:q.worker,journal:q.journal,seq:ref.seq,sample,lineage};
  }
  retain(config: RawRetention, now = Date.now()) {
    const result = runRetention(config, this.path,
      () => retireCentralRawCycle(this.db, this.coordinatorId, config.directory, config.days, now), now);
    return { ...result, ...this.storage() };
  }
  storage() {
    return { mainBytes: statSync(this.path).size,
      walBytes: statSync(this.path + "-wal", { throwIfNoEntry: false })?.size ?? 0,
      reusableBytes: reusableBytes(this.db) };
  }
  pressured() {
    const { mainBytes, walBytes, reusableBytes } = this.storage();
    const disk = statfsSync(this.path);
    const quota = this.quotaMiB * 1024 * 1024;
    return mainBytes - reusableBytes + walBytes >= quota * 0.9 || disk.bavail * disk.bsize < Math.min(quota / 10, 64 * 1024 * 1024);
  }
  close() {
    try {
      this.db.close();
    } finally {
      this.lock.close();
    }
  }
}
