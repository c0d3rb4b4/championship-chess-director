import {Chess} from "chess.js";
import {digest} from "../contracts.js";
import type {Demand} from "../local-queue.js";
import {validatedTarget, type RawTarget} from "./shadow.js";

export type Authority = Exclude<RawTarget,string>;
export type SceneNeeds = {root:Authority; scene:string; candidates:string[]; frames:{fen:string;san:string}[]; index:number};
export type ReplayNeed = {archive?:true; root:Authority; scene:string; ply:number; fen:string};
export interface LocalNeeds { live:RawTarget; scene?:SceneNeeds; replay?:ReplayNeed }

// Called in the local coordinator thread, never from a programme read. Each score request
// replays its own full path. Encoder/viewer count and clock progress do not enter job identity.
export function demandId(binding:Pick<import("./archive.js").Binding,"gameIdentity"|"selectionEpoch"|"mainlineRevision"|"positionKey">,key:string,sceneId?:string) {
  return digest([binding.gameIdentity,binding.selectionEpoch,binding.mainlineRevision,sceneId,key,binding.positionKey]);
}
export function demandRows(needs:LocalNeeds) {
  const rows: {id:string; purpose:Demand["purpose"]; priority:Demand["priority"]; sceneId?:string;
    gameIdentity:string; selectionEpoch:number; mainlineRevision:number; authorityRootId:number; multiPv:number;
    budget:{kind:"infinite"}; position:NonNullable<Exclude<ReturnType<typeof validatedTarget>,string>>["position"]}[]=[];
  function add(root:Authority,purpose:Demand["purpose"],priority:Demand["priority"],key:string,sceneId?:string) {
    const t=validatedTarget(root);
    if(typeof t==="string")return;
    const {gameIdentity,selectionEpoch,mainlineRevision,authorityRootId}=t.binding;
    const id=demandId(t.binding,key,sceneId);
    if(!rows.some(r=>r.id===id)) rows.push({id,purpose,priority,sceneId,gameIdentity,selectionEpoch,mainlineRevision,
      authorityRootId,multiPv:purpose==="live-alternatives"?2:1,budget:{kind:"infinite"},position:t.position});
  }
  if(typeof needs.live!=="string")add(needs.live,"live-alternatives","live-alternatives","alternatives");
  if(needs.scene){
    const {root,scene,candidates,frames,index}=needs.scene,sceneId=digest([scene]);
    // Verify the released root before deriving any children. An optional stale candidate
    // cannot poison the rest of the demand set or be accepted as a score at the parent.
    if(typeof validatedTarget(root)!=="string"){
      for(const san of new Set(candidates.slice(0,6))){
        const board=new Chess(root.fen);
        try {const move=board.move(san);add({...root,fen:move.after,moves:[...root.moves,move.san]},"candidate","upcoming","candidate",sceneId);}
        catch { /* optional illegal provider move */ }
      }
      if(frames[0]?.fen===root.fen && Number.isSafeInteger(index) && index>=0 && index<frames.length){
        const board=new Chess(root.fen), moves=[...root.moves];
        for(let i=0;i<Math.min(frames.length,index+3,9);i++){
          if(i){try{const move=board.move(frames[i].san);if(move.after!==frames[i].fen)break;moves.push(move.san);}
            catch{break;}}
          if(i>=index)add({...root,moves,fen:frames[i].fen},"variation",i===index?"visible":"upcoming",String(i),sceneId);
        }
      }
    }
  }
  if(needs.replay){
    const {root,scene,ply,fen}=needs.replay;
    if(Number.isSafeInteger(ply)&&ply>=0&&ply<=root.moves.length){
      // Validate the source archive in full even when the selected replay frame is earlier.
      validatedTarget(root);
      add({...root,moves:root.moves.slice(0,ply),fen},"replay","visible","replay",digest([scene]));
    }
  }
  return rows;
}
