import {digest} from "../contracts.js";
import {demandRows,type LocalNeeds} from "./local-needs.js";
import type {LocalAlternativesProjection} from "./projection.js";

// The producer and receiver check the same director-owned scene inputs. Invalidating
// an entire frozen scene on a frame change is deliberately conservative in shadow.
export function sceneScope(needs:LocalNeeds, replay:boolean) {
  const inputs=replay?needs.replay:needs.scene;
  return inputs && digest(["scene-input-v1",inputs]);
}
export function scalarTargets(needs:LocalNeeds) {
  return demandRows({...needs,live:"idle"}).flatMap(d=>{
    const replay=d.purpose==="replay", scene=replay?needs.replay:needs.scene;
    if (!scene || !d.sceneId || !(d.purpose==="candidate" || d.purpose==="variation" || d.purpose==="replay")) return [];
    const a=scene.root;
    const frame=d.purpose==="variation"?d.position.movesUci.length-a.moves.length:replay?needs.replay!.ply:undefined;
    const move=d.purpose==="candidate"?d.position.movesUci.at(-1):undefined;
    return [{d,frame,move,scope:sceneScope(needs,replay)!,archive:replay && needs.replay?.archive===true,
      witness:digest([a.startFen,a.moves,a.fen]),binding:{gameIdentity:d.gameIdentity,mainlineRevision:d.mainlineRevision,
        selectionEpoch:d.selectionEpoch,authorityRootId:d.authorityRootId,positionKey:d.position.positionKey,
        authorityEligibleAt:a.eligible,delayMs:a.delayMs}}];
  });
}
export type ScalarTarget=ReturnType<typeof scalarTargets>[number];
export interface SceneProjection extends Omit<LocalAlternativesProjection,"kind"|"set"> {
  kind:"local-scene-score";
  frame?:number;
  move?:string;
  purpose:string;
  scene:string;
  scope:string;
  archive:boolean;
}
export function sceneProjectionId(p:Omit<SceneProjection,"id">) {
  return digest([p.kind,p.worker,p.journal,p.seq,p.profile,p.demand,p.revision,p.boot,p.fence,p.scope,
    p.purpose,p.scene,p.archive,p.binding]);
}

// Produced only for rows included in an acknowledged replacement. The short-lived
// permit is process-local. No lease credentials cross into presentation code.
export interface SceneReadPermit {
  sinceRevision:string; ownerRevision:number; boot:string; fence:string; revision:string; worker:string; journal:string;
  profiles:string[]; demand:string; purpose:string; scope:string; positionKey:string;
  epoch:number; root:number; identity:string; delay:number; archive:boolean;
}
