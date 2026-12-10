import { localConnection } from "../analysis/director/worker-client.js";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ShadowAnalysis } from "./shadow-analysis.js";
import { liveProviderPolicy } from "./live-provider.js";
import { createBroadcastServer } from "./http.js";

const port = Number(process.env.PORT ?? 3000);
const dockerGateway = process.env.DIRECTOR_DOCKER_GATEWAY;
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("PORT must be 1–65535");
const dbPath = process.env.BROADCAST_DB ?? process.env.DEMO_DB ?? resolve("data/demo.sqlite");
if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
const app = createBroadcastServer({
  dbPath,
  operatorLiveProviderControl: process.env.ANALYSIS_LIVE_PROVIDER_CONTROL === "1",
  liveProviderPolicy: liveProviderPolicy(process.env.ANALYSIS_LIVE_PROVIDER_POLICY),
  liveProviderStabilityMs: Number(process.env.ANALYSIS_LIVE_PROVIDER_STABILITY_MS ?? 2000),
  publishLocalAuxiliary: process.env.ANALYSIS_LOCAL_AUXILIARY_PUBLICATION === "1",
  localDemandShadow:process.env.ANALYSIS_LOCAL_DEMAND_SHADOW==="1",
  localRehearsal: process.env.ANALYSIS_LOCAL_REHEARSAL_CONFIG
    ? localConnection(JSON.parse(readFileSync(process.env.ANALYSIS_LOCAL_REHEARSAL_CONFIG,"utf8"))) : undefined,
  shadow: process.env.ANALYSIS_SHADOW_CONFIG ? new ShadowAnalysis(process.env.ANALYSIS_SHADOW_CONFIG) : undefined,
  startInDemo: process.env.START_IN_DEMO === "1",
  delayMs: Number(process.env.PROGRAMME_DELAY_SECONDS ?? 0) * 1000,
  cataloguePath: process.env.CHAMPIONSHIP_CATALOGUE,
  publicDir: resolve("dist/public"),
  dockerGateway,
});
app.server.listen(port, dockerGateway ? "0.0.0.0" : "127.0.0.1", () => {
  console.log(`Programme: http://127.0.0.1:${port}/programme`);
  console.log(`Local operator: http://127.0.0.1:${port}/operator`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
