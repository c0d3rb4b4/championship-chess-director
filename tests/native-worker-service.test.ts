import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";
import { DEFAULT_POSITION } from "chess.js";
import { position } from "../src/analysis/contracts.js";
import type { startDeepService, WorkerConfig } from "../src/analysis/service.js";

function credentials(dir: string) {
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  ssl("req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-keyout", "ca.key",
    "-out", "ca.crt", "-days", "1", "-subj", "/CN=worker-test");
  for (const name of ["worker", "director", "diagnostic", "rehearsal"]) {
    ssl("req", "-new", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-keyout", name + ".key",
      "-out", name + ".csr", "-subj", "/CN=" + name);
    writeFileSync(join(dir, "extensions"), name === "worker" ? "extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n" : "extendedKeyUsage=clientAuth\n");
    ssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1",
      "-extfile", "extensions", "-out", name + ".crt");
  }
}

test("deep worker authenticates every route, rebinds clocks, tails committed rows and reboots fenced and idle", { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "native-worker-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  credentials(dir);
  await build({ entryPoints: ["src/analysis/service.ts", "src/analysis/journal-writer.ts"], bundle: true, platform: "node",
    format: "esm", outExtension: { ".js": ".mjs" }, outdir: dir, logLevel: "silent" });
  const { startDeepService: start }: { startDeepService: typeof startDeepService } = await import(pathToFileURL(join(dir, "service.mjs")).href);
  const fixture = join(dir, "stockfish");
  copyFileSync(resolve("tests/support/native-uci.cjs"), fixture); chmodSync(fixture, 0o755);
  const binary = process.env.ANALYSIS_TEST_STOCKFISH ?? fixture;
  const engineName = process.env.ANALYSIS_TEST_ENGINE_NAME ?? "Stockfish transcript";
  const pin = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const cert = (name: string) => readFileSync(join(dir, name + ".crt"));
  const fingerprint = (name: string) => new X509Certificate(cert(name)).fingerprint256.replaceAll(":", "").toLowerCase();
  const config: WorkerConfig = { workerId: "compute", addresses: ["127.0.0.1"], port: 0, binary,
    node: { role: "deep", engineName, binarySha256: pin, threads: 1, hashMiB: 16 }, journal: join(dir, "worker.sqlite"),
    cert: join(dir, "worker.crt"), key: join(dir, "worker.key"), ca: join(dir, "ca.crt"), principals: [
      { role: "coordinator", sha256: fingerprint("director"), coordinatorId: "prod" },
      { role: "diagnostic", sha256: fingerprint("diagnostic") }] };
  let service = await start(config);
  t.after(async () => { await service.close(); });
  async function port() {
    const server = service.listeners[0];
    if (!server.listening) await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }
  async function open(path: string, method = "GET", data?: unknown, principal = "director", servername?: string) {
    const connection = { hostname: "127.0.0.1", port: await port(), path, method, ca: cert("ca"), servername,
      ...(principal && { cert: cert(principal), key: readFileSync(join(dir, principal + ".key")) }), agent: false as const };
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(connection, resolve); req.on("error", reject); req.end(data && JSON.stringify(data));
    });
  }
  async function call(path: string, method = "GET", data?: unknown, principal = "director", servername?: string) {
    const res = await open(path, method, data, principal, servername);
    let content = "";
    for await (const chunk of res) content += chunk;
    return { status: res.statusCode, data: JSON.parse(content) };
  }
  const { journalId, analysisProfileId, workerBootId } = (await call("/v1/capabilities")).data;
  await assert.rejects(call("/v1/health", "GET", undefined, ""));
  await assert.rejects(call("/v1/health", "GET", undefined, "director", "wrong.invalid"));
  assert.equal((await call("/v1/health", "GET", undefined, "rehearsal")).status, 403);
  const who = { protocolVersion: 1, journalId, coordinatorId: "prod", incarnationId: "director-boot" };
  assert.equal((await call("/v1/leases", "POST", who, "diagnostic")).status, 403);
  const lease = (await call("/v1/leases", "POST", who)).data;
  assert.equal((await call("/v1/leases", "POST", { ...who, incarnationId: "competing" })).status, 409);
  const guard = { ...who, leaseId: lease.leaseId, fence: lease.fence };
  const history = { variant: "standard", history: "full", startFen: DEFAULT_POSITION, movesUci: ["e2e4"] } as const;
  const { fen, positionKey } = position(history);
  const desired = { role: "deep", state: "running", revision: "1", gameIdentity: "round", selectionEpoch: 1,
    mainlineRevision: 1, authorityRootId: 5, position: { ...history, fen, positionKey }, analysisProfileId,
    options: { threads: 1, hashMiB: 16, multiPv: 1 }, limit: { kind: "infinite" } };
  const command = { ...guard, expectedRevision: "0", commandId: "start", desired };
  const route = "/v1/slots/deep/assignment";
  assert.equal((await call(route, "PUT", { ...command, desired: { ...desired, position: { ...desired.position, fen: DEFAULT_POSITION } } })).status, 400);
  assert.equal((await call(route, "PUT", command)).status, 200);
  assert.equal((await call(route, "PUT", command)).status, 200);
  const historyUrl = "/v1/history?journalId=" + journalId + "&after=0";
  let entries;
  for (let tries = 0; tries < 150; tries++) {
    const page = await call(historyUrl);
    assert.equal(page.status, 200, page.data.error);
    entries = page.data.entries;
    if (entries.some((r: { event: { info?: { pv?: string[] } } }) => r.event.info?.pv?.length)) break;
    await sleep(20);
  }
  const starts = entries.filter((r: { event: { kind: string } }) => r.event.kind === "start");
  assert.equal(starts.length, 1);
  assert.ok(entries.some((r: { event: { info?: { pv?: string[] } } }) => r.event.info?.pv?.length));
  assert.equal(starts[0].event.assignmentRevision, "1");
  const sub = await open("/v1/events?journalId=" + journalId + "&after=" + entries.at(-1).eventSeq);
  try {
    const rebinding = { ...command, commandId: "clock", expectedRevision: "1", desired: { ...desired, revision: "2", authorityRootId: 6 } };
    assert.equal((await call(route, "PUT", rebinding)).status, 200);
    const deadline = setTimeout(() => sub.destroy(Error("Cursor did not reach rebind")), 5000);
    try {
      let content = "";
      for await (const chunk of sub) {
        content += chunk.toString();
        if (content.includes('"authorityRootId":6')) break;
      }
      assert.ok(content.includes("id: " + journalId + ":"));
    } finally { clearTimeout(deadline); }
  } finally { sub.destroy(); }
  const status = (await call("/v1/status")).data;
  assert.equal(status.actual.segment.searchId, starts[0].event.segment.searchId);
  assert.equal(status.revision, "2");
  assert.deepEqual(status.desired, { state: "running", positionKey, authorityRootId: 6 });
  assert.equal((await call(route, "PUT", { ...command, desired: { ...desired, authorityRootId: 9 } })).status, 409);
  const pause = { ...guard, expectedRevision: "2", commandId: "stop", desired: { role: "deep", state: "paused", revision: "3" } };
  assert.equal((await call(route, "PUT", pause)).status, 200);
  const before = (await call(historyUrl)).data;
  assert.equal((await call("/v1/acks", "POST", { ...guard, through: before.last }, "diagnostic")).status, 403);
  assert.equal((await call("/v1/acks", "POST", { ...guard, through: before.last })).status, 200);
  await service.close();
  service = await start(config);
  const reboot = (await call("/v1/status")).data;
  assert.equal(reboot.journalId, journalId); assert.notEqual(reboot.workerBootId, workerBootId);
  assert.deepEqual(reboot.desired, { state: "paused" });
  assert.equal(reboot.actual.phase, "off"); assert.equal(reboot.acknowledged, before.last);
  assert.equal((await call("/v1/leases/" + lease.leaseId + "/renew", "POST", guard)).status, 409);
  const replay = (await call(historyUrl)).data;
  assert.deepEqual(replay.entries.slice(0, before.entries.length), before.entries);
  assert.equal((await call("/v1/history?journalId=old&after=0")).data.error, "HISTORY_GAP");
});
