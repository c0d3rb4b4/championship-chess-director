// Off-air maintenance operation selected through the installation-gated director API.
// Use the configured coordinator TLS identity. Never share its key with a browser.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { counter } from "../analysis/contracts.js";
import { id } from "../analysis/wire.js";
import { WorkerClient, tlsOptions, type LocalConnection } from "../analysis/director/worker-client.js";
import type { LegacyStockfish } from "./legacy-stockfish.js";
import type { ExecutionOwner, Store } from "./store.js";

export async function transferLocal(store: Store, legacy: LegacyStockfish, config: LocalConnection,
    expectedRevision: number, target: ExecutionOwner, signal: AbortSignal) {
  // The exclusive transaction serializes side effects across awaits, crashes and other directors.
  // A competing transition fails immediately without touching either engine.
  if (store.path === ":memory:") throw Error("DURABLE_OWNER_REQUIRED");
  const lock = new DatabaseSync(resolve(store.path) + ".transfer-lock");
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const previous = store.localExecution();
    if (previous.revision !== expectedRevision) throw Error("STALE_LOCAL_TRANSFER");
    const intent = store.beginLocalTransfer(expectedRevision, target, config.workerId, config.journalId);
    await legacy.drain();
    legacy.verifyDrained();
    const tls=tlsOptions(config);
    const clients=config.endpoints.map(url=>new WorkerClient(url,tls));
    let client=clients[0];
    const call = (path: string, method = "GET", body?: object) => client.json(path, method, body, signal);
    let cap;
    try {cap=await call("/v1/capabilities");}
    catch (e) {
      if(clients.length<2 || signal.aborted)throw e;
      client=clients[1];cap=await call("/v1/capabilities");
    }
    if (cap.protocolVersion !== 1 || cap.workerId !== config.workerId || cap.journalId !== config.journalId ||
        cap.role !== "local" || cap.allocationBarrier !== 1 || cap.analysisProfileId !== config.analysisProfileId)
      throw Error("LOCAL_WORKER_IDENTITY");
    const workerBootId = id(cap.workerBootId);
    const identity = {protocolVersion: 1, coordinatorId: config.coordinatorId, incarnationId: randomUUID(), journalId: config.journalId};
    const waitUntil=performance.now()+1500;
    let lease;
    for(;;){
      try{lease=await call("/v1/leases","POST",identity);break;}
      catch(e){if(!(e instanceof Error) || e.message!=="LEASE_BUSY" || performance.now()>=waitUntil)throw e;
        await delay(100,undefined,{signal});}
    }
    if (lease.protocolVersion !== 1 || lease.workerId !== config.workerId || lease.journalId !== config.journalId ||
        lease.workerBootId !== workerBootId || lease.coordinatorId !== identity.coordinatorId || lease.incarnationId !== identity.incarnationId)
      throw Error("LOCAL_WORKER_IDENTITY");
    const guard = {...identity, fence: counter(lease.fence), leaseId: id(lease.leaseId)};
    let revision = counter(lease.revision);
    const checked = (s: Record<string, unknown>) => {
      if (s.protocolVersion !== 1 || s.workerId !== config.workerId || s.journalId !== config.journalId ||
          s.workerBootId !== workerBootId || s.fence !== guard.fence || s.revision !== revision)
        throw Error("STALE_LOCAL_ALLOCATION");
    };
    const status = await call("/v1/status");
    checked(status);
    if (status.localOrphanUnverified !== false) throw Error("LOCAL_ORPHAN_UNVERIFIED");
    if (status.recording?.recording !== "ready" || status.inhibited) throw Error("RECORDING_FAILED");
    if (!status.localParked) {
      // Also clear a prior native run when recovering an interrupted transfer.
      const next = String(BigInt(revision) + 1n);
      const accepted = await call("/v1/slots/local/demands", "PUT", {...guard, commandId: randomUUID(), expectedDemandSetRevision: revision,
        desired: {state: "idle", demands: [], schedulingPolicy: "v1", workerBootId,
          resourceProfileId: config.analysisProfileId, demandSetRevision: next}});
      if (accepted.acceptedDemandSetRevision !== next) throw Error("DEMAND_SET_NOT_ACCEPTED");
      revision = next;
    }
    const parkBody = {...guard, workerBootId, expectedDemandSetRevision: revision};
    const deadline = performance.now() + 10000;
    for (;;) {
      try {
        const proof = await call("/v1/slots/local/park", "POST", parkBody);
        checked(proof);
        if (proof.localParked !== true) throw Error("ALLOCATION_UNCONFIRMED");
        break;
      } catch (e) {
        if (!(e instanceof Error) || e.message !== "ALLOCATION_BUSY" || performance.now() >= deadline) throw e;
        await delay(50, undefined, {signal});
      }
    }
    // Native starts parked. Its demand owner must acquire a new fence, verify the durable
    // owner, then explicitly arm. This operation never starts analysis.
    store.bindLocalBoot(intent.revision,workerBootId);
    const result = store.finishLocalTransfer(intent.revision, target);
    if (target === "legacy") legacy.reopen();
    return result;
  } finally { lock.close(); }
}
