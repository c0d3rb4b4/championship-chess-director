import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import {scalarTargets,type ScalarTarget} from "./scene-projection.js";
import { recordLocal } from "./local-recorder.js";
import { localConnection } from "./worker-client.js";
import { ShadowArchive } from "./archive.js";
import { ProjectionRecovery } from "./projection-recovery.js";
import { ShadowCoordinator } from "./shadow.js";
import { probeRoutes, shadowConfig } from "./worker-client.js";

const port = parentPort!;
const config = shadowConfig(JSON.parse(readFileSync(workerData.path, "utf8")));
if (workerData.op === "doctor") {
  const local = workerData.local && localConnection(workerData.local);
  const [routes, localRoutes] = await Promise.all([probeRoutes(config), local && probeRoutes(local, "local")]);
  port.postMessage({ version: 1, runtime: "director", routes, localRoutes });
  port.close();
} else {
  const archive = new ShadowArchive(config.archive, config.coordinatorId, config.quotaMiB, config);
  port.postMessage({source:{worker:config.workerId,journal:config.journalId,profile:config.analysisProfileId}});
  const retentionConfig = config.rawRetention;
  const retention = retentionConfig && setInterval(() => {
    port.postMessage({ retention: archive.retain(retentionConfig) });
  }, retentionConfig.intervalMs);
  const coordinator = new ShadowCoordinator(config, archive, (state) => port.postMessage(state));
  const stop = new AbortController();
  const local = workerData.local && localConnection(workerData.local);
  let scenes:ScalarTarget[]=[];
  const sameDeployment=local && local.coordinatorId===config.coordinatorId && local.workerId!==config.workerId;
  let localSource=local && sameDeployment ? archive.knownLocalSource(local.workerId,local.journalId,local.analysisProfileId) : undefined;
  const recording = local && sameDeployment
    ? recordLocal(local, archive, stop.signal, state => port.postMessage({local:state}),
        {scenes:()=>scenes,binding:()=>coordinator.liveBinding,source:s=>{archive.rememberLocalSource(s,local.analysisProfileId);localSource=s;}}).catch(() =>
        port.postMessage({local:{state:"blocked",worker:local.workerId,journal:local.journalId,path:0,reason:"RECORDING_FAILED"}}))
    : undefined;
  if (local && !recording) port.postMessage({local:{state:"blocked",worker:local.workerId,journal:local.journalId,path:0,reason:"WORKER_IDENTITY"}});
  // Only one bounded batch crosses the thread boundary at a time. An unacknowledged
  // batch stays in SQLite if either side dies, including after a broadcaster commit.
  let inflight = false;
  const recovery=new ProjectionRecovery(archive);
  let recoveryFailed=false;
  const failed=(reason:string)=>{
    recoveryFailed=true;
    try {archive.projectionRecoveryGap(reason,{});} catch { /* status remains visible even if disk is full */ }
    port.postMessage({recoveryFailure:reason});
  };
  const delivery = setInterval(() => {
    if (inflight || recoveryFailed) return;
    if (!recovery.ready) {
      try {const request=recovery.request();if(request) port.postMessage({recovery:request});}
      catch {failed("PROJECTION_RECOVERY_FAILED");}
      return;
    }
    const sources=[{worker:config.workerId,journal:config.journalId,profile:config.analysisProfileId}];
    if(localSource && local) sources.push(localSource,{...localSource,profile:local.analysisProfileId});
    const items = archive.dueRecoveredProjections(Date.now(),sources);
    items.push(...archive.dueProjections(Date.now()));
    if (localSource) items.push(...archive.dueAlternatives(Date.now(),localSource));
    if (localSource && local) items.push(...archive.dueScenes(Date.now(),localSource,local.analysisProfileId));
    if (items.length) { inflight=true; port.postMessage({projections:[...new Map(items.map(i=>[i.id,i])).values()]}); }
  },500);
  port.on("message", async (msg) => {
    if (msg.op === "recovered") {
      if (!recoveryFailed) try {
        recovery.accept(msg.reply);
        if (recovery.ready) port.postMessage({recoveryReady:true});
      } catch(error) {failed((error as Error).message);}
    } else if (msg.op==="recovery-failed") failed(msg.reason);
    else if (msg.op === "set") coordinator.set(msg.target);
    else if (msg.op==="needs") {try {scenes=scalarTargets(msg.needs);}catch{scenes=[];}}
    else if (msg.op === "settle") {
      for (const {id,disposition} of msg.results) archive.settleProjection(id,disposition);
      inflight=false;
    } else if (msg.op === "close") {
      clearInterval(delivery);
      clearInterval(retention);
      try {
        stop.abort();
        await Promise.all([coordinator.close(), recording]);
      } finally {
        archive.close();
        port.close();
      }
    }
  });
}
