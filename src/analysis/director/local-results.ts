// This archive index holds observation references. Authority and programme release are
// checked separately. A lookup never changes a demand or calls the worker.
import type { DatabaseSync } from "node:sqlite";
import { profileId, type Installation } from "../contracts.js";
import type { EngineEvent } from "../engine.js";
import { exactSample, type Demand } from "../local-queue.js";
import type { Incoming } from "./archive.js";

export type LocalRead = {
  worker: string; journal: string; node: Installation; boot: string; fence: string; revision: string;
  authority: {gameIdentity:string; selectionEpoch:number; mainlineRevision:number; authorityRootId:number};
  demandId: string; sceneId?:string; purpose:Demand["purpose"]; positionKey: string; workerNow: number; receivedThrough: number;
};
export function createLocalIndex(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_index_checkpoint(singleton INTEGER PRIMARY KEY CHECK(singleton=1),worker TEXT NOT NULL,journal TEXT NOT NULL,seq TEXT NOT NULL);
    INSERT OR IGNORE INTO local_index_checkpoint VALUES(1,'','','');
    CREATE TABLE IF NOT EXISTS local_sample_refs(
    worker TEXT, journal TEXT, seq TEXT, job TEXT, position_key TEXT, profile TEXT, kind TEXT,
    depth INTEGER, receipt INTEGER, PRIMARY KEY(worker,journal,seq,kind));
    CREATE INDEX IF NOT EXISTS local_best ON local_sample_refs(worker,journal,job,position_key,profile,kind,depth DESC,receipt DESC);
    CREATE INDEX IF NOT EXISTS latest_local_membership ON observations(worker,journal,length(seq) DESC,seq DESC)
      WHERE json_extract(payload,'$.kind')='demands';`);
}
export function indexLocalLine(db: DatabaseSync, entry: Incoming, receipt: number, hasOrigin: () => boolean) {
  const event = entry.event;
  if (event.kind !== "line" || !event.dispatchId || event.diagnostic) return;
  const line = event as unknown as Extract<EngineEvent,{kind:"line"}>;
  const s = line.segment;
  if (!s?.analysisProfileId || !s.jobId || !s.positionKey || !s.searchId || !s.engineGeneration) return;
  const add = (kind: string, depth: number) => db.prepare("INSERT INTO local_sample_refs VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(worker,journal,seq,kind) DO NOTHING")
    .run(entry.workerId,entry.journalId,entry.eventSeq,s.jobId,s.positionKey,s.analysisProfileId,kind,depth,receipt);
  const scalar = exactSample(line);

  const set = line.coherentObservedSet;
  const coherent = set?.rows.length && s.multiPv > 1 && set.iterationCompletion === "unknown" &&
      set.rows.every((r,i)=>r.rank===i+1 && r.depth===set.rows[0].depth && r.whiteScore.bound==="exact" && r.pv.length);
  if ((!scalar && !coherent) || !hasOrigin()) return;
  if (scalar) add("scalar",scalar.row.depth);
  if (coherent) add("set",set.rows[0].depth);
}
export function localReference(db: DatabaseSync, q: LocalRead) {
  if (q.node.role !== "local" || !Number.isFinite(q.workerNow) || q.workerNow<0 || !Number.isSafeInteger(q.receivedThrough)) return;
  const latest = db.prepare(`SELECT payload FROM observations WHERE worker=? AND journal=?
    AND json_extract(payload,'$.kind')='demands' ORDER BY length(seq) DESC,seq DESC LIMIT 1`).get(q.worker,q.journal);
  if (!latest) return;
  const {desired,revision,fence} = JSON.parse(String(latest.payload));
  if (revision!==q.revision || fence!==q.fence || desired.workerBootId!==q.boot || desired.state!=="running" ||
      desired.resourceProfileId!==profileId(q.node,1,{kind:"infinite"})) return;
  const d = (desired.demands as (Demand & LocalRead["authority"] & {jobId:string;sceneId?:string})[]).find(d=>d.id===q.demandId && d.position.positionKey===q.positionKey);
  if (!d || d.authorityRootId!==q.authority.authorityRootId || d.selectionEpoch!==q.authority.selectionEpoch ||
      d.gameIdentity!==q.authority.gameIdentity || d.mainlineRevision!==q.authority.mainlineRevision ||
      d.sceneId!==q.sceneId || d.purpose!==q.purpose || (d.expiresAt!==undefined && d.expiresAt<=q.workerNow)) return;
  const kind = d.multiPv===1?"scalar":"set";
  // Prefer a dedicated scalar. A coalesced automatic scalar can also use the actual
  // two-line search's rank one. Finite comparisons require their exact budget profile.
  const widths = d.multiPv===1 && d.budget.kind==="infinite" ? [1,2] : [d.multiPv];
  for (const width of widths) {
    const ref=db.prepare(`SELECT seq FROM local_sample_refs WHERE worker=? AND journal=? AND job=? AND position_key=?
      AND profile=? AND kind=? AND receipt<=? ORDER BY depth DESC,receipt DESC,length(seq) DESC,seq DESC LIMIT 1`)
      .get(q.worker,q.journal,d.jobId,q.positionKey,profileId(q.node,width,d.budget),kind,q.receivedThrough);
    if (ref) return {seq:String(ref.seq),kind};
  }
}
