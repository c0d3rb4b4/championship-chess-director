import type { LocalRecording } from "./local-recorder.js";
// One thread per rehearsal-configured director. SQLite and history validation run off the programme tick.
import {parentPort,workerData} from "node:worker_threads";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {sceneScope,type SceneReadPermit} from "./scene-projection.js";
import {counter,installation,profileId} from "../contracts.js";
import {id} from "../wire.js";
import {demandRows,type LocalNeeds} from "./local-needs.js";
import {localConnection,WorkerClient,tlsOptions} from "./worker-client.js";

const port=parentPort!, config=localConnection(workerData.config), db=new DatabaseSync(workerData.db,{readOnly:true});
const exclusive=new DatabaseSync(workerData.db+".demand-lock");
exclusive.exec("BEGIN EXCLUSIVE");
const owner=db.prepare("SELECT revision,owner,worker,journal,boot FROM local_execution WHERE singleton=1");
const tls=tlsOptions(config), clients=config.endpoints.map(x=>new WorkerClient(x,tls));
let path=0;
const incarnationId=randomUUID(), stop=new AbortController();
let needs:LocalNeeds|undefined, version=0;
let inputId=0, profiles:string[]=[];
let recorded:LocalRecording|undefined, acknowledged="0", ackAfter=0;
port.on("message",msg=>{
  if(msg.op==="close")stop.abort();
  else if(msg.op==="recorded"){
    if ((recorded?.state==="blocked") !== (msg.state?.state==="blocked")) version++;
    recorded=msg.state;
  }
  else if(msg.op==="needs"){needs=msg.needs;inputId=msg.inputId;version++;}
});
type Guard={protocolVersion:number; coordinatorId:string;incarnationId:string;journalId:string;leaseId:string;fence:string};
let emptyVersion=-1, emptyOwner=-1;
let continuous=new Map<string,string>(), validThrough=0;
let guard:Guard|undefined, boot="", revision="0", ownerRevision=-1, applied=-1, renew=0, refresh=0;
const call=(route:string,method="GET",body?:unknown)=>clients[path].json(route,method,body,stop.signal);
async function release(){
  const g=guard;guard=undefined; applied=-1;refresh=0;
  if(!g)return;
  try {await clients[path].json("/v1/leases/"+g.leaseId,"DELETE",g,AbortSignal.timeout(1200));}catch{/* TTL fences lost contact. */}
}
function current(){
  const o=owner.get();
  return o?.owner==="native" && o.worker===config.workerId && o.journal===config.journalId ? o : undefined;
}
async function tick(){
  const o=current();
  if(!o || (guard && (o.revision!==ownerRevision || o.boot!==boot))){
    if(guard){await release();port.postMessage({state:"idle",count:0});}
    return;
  }
  if(!needs || (!guard && recorded?.state==="blocked"))return;
  if(!guard && version===emptyVersion && o.revision===emptyOwner)return;
  if(!guard){
    continuous.clear();
    const cap=await call("/v1/capabilities");
    if(cap.protocolVersion!==1 || cap.workerId!==config.workerId || cap.journalId!==config.journalId ||
        cap.role!=="local" || cap.allocationBarrier!==1 || cap.workerBootId!==o.boot ||
        cap.analysisProfileId!==config.analysisProfileId)throw Error("LOCAL_WORKER_IDENTITY");
    const node=installation(cap.profile);
    profiles=[1,2].map(width=>profileId(node,width,{kind:"infinite"}));
    if(profiles[0]!==config.analysisProfileId)throw Error("LOCAL_WORKER_IDENTITY");
    if(typeof needs.live==="string" && !needs.scene && !needs.replay){
      const status=await call("/v1/status");
      if(status.workerId===cap.workerId && status.journalId===cap.journalId && status.workerBootId===cap.workerBootId &&
          status.localParked===true && status.actual?.phase==="off"){
        emptyOwner=Number(o.revision);emptyVersion=version;port.postMessage({state:"idle",count:0});return;
      }
    }
    const who={protocolVersion:1,coordinatorId:config.coordinatorId,incarnationId,journalId:config.journalId};
    const lease=await call("/v1/leases","POST",who);
    if(lease.protocolVersion!==1 || lease.workerId!==cap.workerId || lease.workerBootId!==cap.workerBootId ||
        lease.journalId!==who.journalId || lease.coordinatorId!==who.coordinatorId || lease.incarnationId!==incarnationId)
      throw Error("LOCAL_WORKER_IDENTITY");
    guard={...who,leaseId:id(lease.leaseId),fence:counter(lease.fence)};
    boot=cap.workerBootId;revision=counter(lease.revision);ownerRevision=Number(o.revision);
    if(current()?.revision!==ownerRevision){await release();return;}
    const armed=await call("/v1/slots/local/arm","POST",{...guard,workerBootId:boot,expectedDemandSetRevision:revision});
    if(armed.localParked!==false || armed.workerBootId!==boot || armed.fence!==guard.fence ||
        armed.journalId!==config.journalId || armed.workerId!==config.workerId)throw Error("ALLOCATION_UNCONFIRMED");
    acknowledged="0";ackAfter=0;
    renew=performance.now()+4500;
  }
  if(current()?.revision!==ownerRevision){await release();return;}
  const now=performance.now();
  if(now>=renew){await call("/v1/leases/"+guard.leaseId+"/renew","POST",guard);renew=now+4500;}
  if(now>=ackAfter && recorded?.state==="recording" && recorded.worker===config.workerId &&
      recorded.journal===config.journalId && recorded.boot===boot && recorded.cursor &&
      BigInt(recorded.cursor)>BigInt(acknowledged)){
    const through=recorded.cursor;
    await call("/v1/acks","POST",{...guard,through});
    acknowledged=through;ackAfter=now+500;
  }
  if(applied===version && now<refresh)return;
  const sampled=Number(process.hrtime.bigint()/1000000n);
  const status=await call("/v1/status");
  if(status.workerId!==config.workerId || status.journalId!==config.journalId || status.fence!==guard.fence ||
      status.workerBootId!==boot || status.revision!==revision || status.localOrphanUnverified!==false ||
      status.recording?.recording!=="ready" || status.inhibited || !Number.isFinite(status.workerMonotonicMs))
    throw Error("LOCAL_STATUS_UNCONFIRMED");
  const v=version, acknowledgedInput=inputId, inputs=needs;
  let rows:ReturnType<typeof demandRows>;
  let invalid=false;
  try{rows=recorded?.state==="blocked"?[]:demandRows(needs);}catch{rows=[];invalid=true;}
  const expiry=Math.floor(status.workerMonotonicMs)+15000;
  // Keep the actual JSON body below the worker limit, even with 4096-ply histories.
  const rank=(r:typeof rows[number])=>r.priority==="visible"?0:r.priority==="live-alternatives"?1:2;
  rows.sort((a,b)=>rank(a)-rank(b));
  let bytes=2048;
  const total=rows.length;
  rows=rows.filter(r=>{const n=Buffer.byteLength(JSON.stringify(r))+64;if(bytes+n>256*1024)return false;bytes+=n;return true;});
  const demands=rows.map(r=>r.purpose==="live-alternatives"?r:{...r,expiresAt:expiry});
  const next=String(BigInt(revision)+1n);
  const desired={state:demands.length?"running":"idle",demands,schedulingPolicy:"v1",workerBootId:boot,
    resourceProfileId:config.analysisProfileId,demandSetRevision:next};
  if(current()?.revision!==ownerRevision){await release();return;}
  const ack=await call("/v1/slots/local/demands","PUT",{...guard,commandId:randomUUID(),expectedDemandSetRevision:revision,desired});
  if(ack.acceptedDemandSetRevision!==next)throw Error("DEMAND_SET_NOT_ACCEPTED");
  revision=next;applied=v;
  refresh=demands.some(d=>d.purpose!=="live-alternatives")?now+6000:Infinity;
  const previous=Number(process.hrtime.bigint()/1000000n)<validThrough?continuous:new Map<string,string>();
  continuous=new Map();validThrough=sampled+15000;
  const permits:SceneReadPermit[]=demands.flatMap(d=>{
    const replay=d.purpose==="replay", scene=replay?inputs.replay:inputs.scene;
    if(!d.sceneId || !scene)return [];
    const scope=sceneScope(inputs,replay)!, key=JSON.stringify([d.id,scope]);
    const sinceRevision=previous.get(key)??revision;continuous.set(key,sinceRevision);
    return [{sinceRevision,ownerRevision,boot,fence:guard!.fence,revision,worker:config.workerId,journal:config.journalId,profiles,
      demand:d.id,purpose:d.purpose,scope,positionKey:d.position.positionKey,
      epoch:d.selectionEpoch,root:d.authorityRootId,identity:scene.root.identity,delay:scene.root.delayMs,archive:replay && !!inputs.replay?.archive}];
  });
  port.postMessage({inputId:acknowledgedInput,permits,validThrough,state:invalid?"invalid-input":demands.length?"running":"idle",count:demands.length,deferred:total-demands.length,revision});
  if(!demands.length){emptyOwner=ownerRevision;emptyVersion=v;await release();}
}
try{
  while(!stop.signal.aborted){
    let wait=100;
    try{await tick();}catch{
      // A lost reply is ambiguous. Re-read identity, lease and actual revision on the
      // next authenticated route. Reuse this incarnation so a route change alone does not stop a search.
      guard=undefined;applied=-1;refresh=0;path=(path+1)%clients.length;
      wait=1500;port.postMessage({state:"unavailable"});
    }
    await sleep(wait,undefined,{signal:stop.signal}).catch(()=>{});
  }
}finally{await release();exclusive.close();db.close();port.close();}
