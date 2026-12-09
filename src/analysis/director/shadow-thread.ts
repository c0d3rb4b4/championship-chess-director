import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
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
  port.on("message", async (msg) => {
    if (msg.op === "set") coordinator.set(msg.target);
    else if (msg.op === "close") {
      try {
        await coordinator.close();
      } finally {
        archive.close();
        port.close();
      }
    }
  });
}
