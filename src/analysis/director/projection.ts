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
