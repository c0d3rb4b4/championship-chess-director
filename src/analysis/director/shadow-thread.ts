import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { recordLocal } from "./local-recorder.js";
import { localConnection } from "./worker-client.js";
import { ShadowArchive } from "./archive.js";
import { ShadowCoordinator } from "./shadow.js";
import { probeRoutes, shadowConfig } from "./worker-client.js";

const port = parentPort!;
const config = shadowConfig(JSON.parse(readFileSync(workerData.path, "utf8")));
if (workerData.op === "doctor") {
  port.postMessage({ version: 1, runtime: "director", routes: await probeRoutes(config) });
  port.close();
} else {
  const archive = new ShadowArchive(config.archive, config.coordinatorId, config.quotaMiB);
  const coordinator = new ShadowCoordinator(config, archive, (state) => port.postMessage(state));
  const stop = new AbortController();
  const local = workerData.local && localConnection(workerData.local);
  const recording = local && local.coordinatorId === config.coordinatorId && local.workerId !== config.workerId
    ? recordLocal(local, archive, stop.signal, state => port.postMessage({local:state})).catch(() =>
        port.postMessage({local:{state:"blocked",worker:local.workerId,journal:local.journalId,path:0,reason:"RECORDING_FAILED"}}))
    : undefined;
  if (local && !recording) port.postMessage({local:{state:"blocked",worker:local.workerId,journal:local.journalId,path:0,reason:"WORKER_IDENTITY"}});
  port.on("message", async (msg) => {
    if (msg.op === "set") coordinator.set(msg.target);
    else if (msg.op === "close") {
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
