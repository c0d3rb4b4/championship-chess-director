import {digest} from "../contracts.js";
import type {ExactRow} from "../observations.js";
import type {Binding} from "./archive.js";

/** Shadow-only feed envelope. No source alias to an existing engine. */
export interface DeepSource { worker:string; journal:string; profile:string }
export interface DeepProjection {
  id: string;
  worker: string;
  journal: string;
  seq: string;
  binding: Binding;
  profile: string;
  witness: string;
  generation: string;
  search: string;
  firstReceipt: number;
  eligibleAt: number;
  row: ExactRow;
}
export function projectionId(worker:string,journal:string,seq:string,b:Binding,profile:string) {
  return digest(["deep-projection-v1",worker,journal,seq,b.gameIdentity,b.selectionEpoch,
    b.mainlineRevision,b.authorityRootId,b.positionKey,profile]);
}
export type Disposition = "accepted" | "superseded";

/** A local live-root set may cross the delay barrier only as one observation. */
export interface LocalAlternativesProjection extends DeepProjection {
  kind: "local-live-alternatives";
  demand: string;
  revision: string;
  originRevision: string;
  originDemands: string[];
  dispatch: string;
  job: string;
  boot: string;
  fence: string;
  set: import("../observations.js").ObservedSet;
}
export function alternativesId(item: Omit<LocalAlternativesProjection,"id">) {
  const b=item.binding;
  return digest([item.kind,item.worker,item.journal,item.seq,item.profile,b.gameIdentity,b.selectionEpoch,
    b.mainlineRevision,b.authorityRootId,b.positionKey,item.demand,item.revision,item.boot,item.fence]);
}
export type ShadowProjection = DeepProjection | LocalAlternativesProjection | import("./scene-projection.js").SceneProjection;
export function isAlternatives(item:ShadowProjection):item is LocalAlternativesProjection {
  return "kind" in item && item.kind==="local-live-alternatives";
}

/** A short-lived grant from the acknowledged local demand coordinator, never a viewer request. */
export interface AlternativesReadPermit {
  sinceRevision:string; ownerRevision:number; boot:string; fence:string; revision:string; worker:string; journal:string;
  profile:string; demand:string; positionKey:string; epoch:number; root:number; identity:string; delay:number;
  mainlineRevision:number; witness:string; width:number;
}
