import {digest} from "../contracts.js";
import {Chess} from "chess.js";
import {sceneScope,type SceneReadPermit} from "./scene-projection.js";
import type {AlternativesReadPermit} from "./projection.js";
import {validatedTarget} from "./shadow.js";
import type {demandRows,LocalNeeds} from "./local-needs.js";

// Call only after the worker durably acknowledges these exact demands. A withdrawn
// or expired grant cannot inherit membership from a previous admission.
export function readPermits(demands:ReturnType<typeof demandRows>, inputs:LocalNeeds,
  grant:{ownerRevision:number;boot:string;fence:string;revision:string;worker:string;journal:string;profiles:string[]},
  previous:ReadonlyMap<string,string>) {
  const continuous=new Map<string,string>(), scenes:SceneReadPermit[]=[], alternatives:AlternativesReadPermit[]=[];
  for(const d of demands){
    const base={...grant,demand:d.id,positionKey:d.position.positionKey,epoch:d.selectionEpoch,root:d.authorityRootId};
    if(d.purpose==="live-alternatives"){
      if(typeof inputs.live==="string")continue;
      const a=inputs.live, target=validatedTarget(a);
      if(typeof target==="string" || d.position.positionKey!==target.position.positionKey || d.authorityRootId!==a.root)continue;
      const key=JSON.stringify([d.id,"live",a]), sinceRevision=previous.get(key)??grant.revision;
      continuous.set(key,sinceRevision);
      alternatives.push({...base,sinceRevision,profile:grant.profiles[1],identity:a.identity,delay:a.delayMs,
        mainlineRevision:a.revision,witness:digest([a.startFen,a.moves,a.fen]),width:Math.min(2,new Chess(a.fen).moves().length)});
    }else{
      const replay=d.purpose==="replay", scene=replay?inputs.replay:inputs.scene;
      if(!d.sceneId || !scene)continue;
      const scope=sceneScope(inputs,replay)!, key=JSON.stringify([d.id,scope]);
      const sinceRevision=previous.get(key)??grant.revision;continuous.set(key,sinceRevision);
      scenes.push({...base,sinceRevision,purpose:d.purpose,scope,identity:scene.root.identity,delay:scene.root.delayMs,
        archive:replay && !!inputs.replay?.archive});
    }
  }
  return {continuous,scenes,alternatives};
}
