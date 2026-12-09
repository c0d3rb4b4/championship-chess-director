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
import type { startWorkerService, WorkerConfig } from "../src/analysis/service.js";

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

async function worker(t: import("node:test").TestContext, role: "local" | "deep") {
  const dir = mkdtempSync(join(tmpdir(), "native-worker-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  credentials(dir);
  await build({ entryPoints: ["src/analysis/service.ts", "src/analysis/journal-writer.ts"], bundle: true, platform: "node",
    format: "esm", outExtension: { ".js": ".mjs" }, outdir: dir, logLevel: "silent" });
  const { startWorkerService: start }: { startWorkerService: typeof startWorkerService } = await import(pathToFileURL(join(dir, "service.mjs")).href);
  const fixture = join(dir, "stockfish");
  copyFileSync(resolve("tests/support/native-uci.cjs"), fixture); chmodSync(fixture, 0o755);
  const binary = process.env.ANALYSIS_TEST_STOCKFISH ?? fixture;
  const engineName = process.env.ANALYSIS_TEST_ENGINE_NAME ?? "Stockfish transcript";
  const pin = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const cert = (name: string) => readFileSync(join(dir, name + ".crt"));
  const fingerprint = (name: string) => new X509Certificate(cert(name)).fingerprint256.replaceAll(":", "").toLowerCase();
  const config: WorkerConfig = { workerId: role === "deep" ? "compute" : "broadcast", localQueueEnabled: role === "local", addresses: ["127.0.0.1"], port: 0, binary,
    node: { role, engineName, binarySha256: pin, threads: 1, hashMiB: 16 }, journal: join(dir, "worker.sqlite"),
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
  return {open, call, port, dir, config, async reboot() { await service.close(); service = await start(config); }};
}

test("deep worker authenticates every route, rebinds clocks, tails committed rows and reboots fenced and idle", { timeout: 30000 }, async t => {
  const {call, open, reboot: restart} = await worker(t, "deep");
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
  await restart();
  const reboot = (await call("/v1/status")).data;
  assert.equal(reboot.journalId, journalId); assert.notEqual(reboot.workerBootId, workerBootId);
  assert.deepEqual(reboot.desired, { state: "paused" });
  assert.equal(reboot.actual.phase, "off"); assert.equal(reboot.acknowledged, before.last);
  assert.equal((await call("/v1/leases/" + lease.leaseId + "/renew", "POST", guard)).status, 409);
  const replay = (await call(historyUrl)).data;
  assert.deepEqual(replay.entries.slice(0, before.entries.length), before.entries);
  assert.equal((await call("/v1/history?journalId=old&after=0")).data.error, "HISTORY_GAP");
});

test("local demand CAS, immutable origins, priority rebind, idle, cache recovery and a fresh post-boot reconciliation", {timeout: 30000}, async t => {
  const {call, reboot} = await worker(t, "local");
  const route = "/v1/slots/local/demands";
  const capabilities = (await call("/v1/capabilities")).data;
  assert.equal(capabilities.queue, true);
  const who = {protocolVersion: 1, journalId: capabilities.journalId, coordinatorId: "prod", incarnationId: "director-1"};
  let lease = (await call("/v1/leases", "POST", who)).data;
  let boot = capabilities.workerBootId;
  const history = {variant: "standard", history: "full", startFen: DEFAULT_POSITION, movesUci: ["e2e4"]} as const;
  const {fen, positionKey} = position(history);
  const d = {id: "frame", purpose: "variation", priority: "visible", gameIdentity: "game", selectionEpoch: 1, mainlineRevision: 1,
    sceneId: "frozen", authorityRootId: 3, position: {...history, fen, positionKey}, multiPv: 1, budget: {kind: "infinite"}};
  function cmd(rev: number, demands: object[], state = "running") {
    return {...who, leaseId: lease.leaseId, fence: lease.fence, commandId: "cmd-" + rev, expectedDemandSetRevision: String(rev - 1),
      desired: {demandSetRevision: String(rev), state, workerBootId: boot, resourceProfileId: capabilities.analysisProfileId,
        schedulingPolicy: "v1", demands}};
  }
  async function statusUntil(predicate: (s: any) => boolean) {
    for (let i = 0; i < 200; i++) { const s = (await call("/v1/status")).data; if (predicate(s)) return s; await sleep(20); }
    assert.fail("Timed out waiting for local slot");
  }
  const first = cmd(1, [d, {...d, id: "also"}]);
  assert.equal((await call(route, "PUT", first, "diagnostic")).status, 403);
  assert.equal((await call("/v1/slots/deep/assignment", "PUT", first)).status, 404);
  assert.equal((await call(route, "PUT", first)).status, 200);
  const live = await statusUntil(s => s.queue.demands[0]?.view?.sample);
  const segment = live.actual.segment;
  assert.deepEqual(live.queue.dispatch.demandIds, ["frame","also"]);
  assert.equal(live.queue.demands[1].view.currentSearchId, segment.searchId);
  assert.equal((await call(route, "PUT", first)).status, 200);
  assert.equal((await call(route, "PUT", cmd(1, []))).data.error, "COMMAND_CONFLICT");
  assert.equal((await call(route, "PUT", cmd(2, [d, {...d, id: "bad", position: {...d.position, fen: DEFAULT_POSITION}}]))).status, 400);
  assert.equal((await call(route, "PUT", cmd(2, [{...d, authorityRootId: 4, priority: "upcoming"}]))).status, 200);
  const edited = (await call("/v1/status")).data;
  assert.equal(edited.actual.segment.searchId, segment.searchId);
  assert.equal(edited.queue.demands.length, 1);
  assert.equal(edited.queue.demandSetRevision, "2"); assert.equal(edited.queue.dispatch.demandSetRevision, "1");
  assert.equal((await call(route, "PUT", cmd(3, [d], "idle"))).status, 200);
  const idle = await statusUntil(s => s.actual.phase === "off");
  assert.ok(idle.queue.demands[0].view.cached);
  assert.equal(idle.queue.demands[0].view.currentDepth, undefined);
  await reboot();
  const cold = (await call("/v1/status")).data;
  assert.equal(cold.actual.phase, "off"); assert.equal(cold.confirmed, false); assert.equal(cold.desired.demandCount, 1);
  assert.equal(cold.queue.demands.length, 0);
  assert.equal((await call(route, "PUT", first)).data.error, "STALE_FENCE");
  lease = (await call("/v1/leases", "POST", who)).data;
  assert.equal((await call(route, "PUT", cmd(4, [d], "paused"))).data.error, "STALE_BOOT");
  boot = cold.workerBootId;
  assert.equal((await call(route, "PUT", cmd(4, [d], "paused"))).status, 200);
  const restored = (await call("/v1/status")).data;
  const view = restored.queue.demands[0].view;
  assert.equal(view.sample.segment.searchId, segment.searchId); assert.ok(view.cached && view.sample.eventSeq);
  assert.equal(view.nodes, idle.queue.demands[0].view.nodes); assert.equal(view.spentMs, idle.queue.demands[0].view.spentMs);
  assert.equal(view.currentDepth, undefined);
  assert.equal((await call(route, "PUT", cmd(5, [{...d, mainlineRevision: 2}], "paused"))).status, 200);
  assert.equal((await call("/v1/status")).data.queue.demands[0].view.sample, undefined);
  const events = (await call("/v1/history?journalId=" + who.journalId + "&after=0&limit=1000")).data.entries;
  assert.equal(events.filter((r: any) => r.event.kind === "start").length, 1);
  const observation = events.find((r: any) => r.eventSeq === view.sample.eventSeq);
  assert.equal(observation.event.demandSetRevision, "1"); assert.equal(observation.event.dispatchId, live.queue.dispatch.dispatchId);
});

test("director shadow receives and ACKs durable events, adopts the same search over a second TLS path and fences corrections", {timeout:30000}, async t=>{
  const {createServer,connect} = await import("node:net");
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {DatabaseSync}=await import("node:sqlite");
  const {dir,port,config,call}=await worker(t,"deep");
  const cap=(await call("/v1/capabilities")).data;
  const endpoint="https://127.0.0.1:"+await port();
  const sockets=new Set<import("node:net").Socket>();
  const relay=createServer(async input=>{
    const output=connect(await port(),"127.0.0.1");
    for (const s of [input,output]) {sockets.add(s);s.on("close",()=>sockets.delete(s)); s.on("error",()=>{input.destroy();output.destroy();});}
    input.on("close",()=>output.destroy()); output.on("close",()=>input.destroy()); input.pipe(output).pipe(input);
  });
  relay.listen(0,"127.0.0.1"); await once(relay,"listening");
  const drop=()=>{if(relay.listening)relay.close();for(const s of sockets)s.destroy();};
  const file=join(dir,"shadow.json"), archive=join(dir,"analysis.sqlite");
  const install={version:1,coordinatorId:"prod",workerId:"compute",journalId:cap.journalId,analysisProfileId:cap.analysisProfileId,
    ca:config.ca,cert:join(dir,"director.crt"),key:join(dir,"director.key"),archive,
    endpoints:["https://127.0.0.1:"+(relay.address() as AddressInfo).port,endpoint]};
  await build({entryPoints:["src/analysis/director/shadow-thread.ts"],bundle:true,platform:"node",format:"esm",
    outfile:join(dir,"shadow-thread.mjs"),logLevel:"silent"});
  writeFileSync(file,JSON.stringify(install));
  const shadow=new ShadowAnalysis(file,pathToFileURL(join(dir,"shadow-thread.mjs")));
  async function until(pred:(s:any)=>boolean){
    for(let i=0;i<200;i++){const s=(await call("/v1/status")).data;if(pred(s))return s;await sleep(25);}
    assert.fail("Shadow did not converge: "+JSON.stringify(shadow.status));
  }
  const afterE4=position({startFen:DEFAULT_POSITION,history:"full",variant:"standard",movesUci:["e2e4"]});
  const raw={identity:"bound game",epoch:3,revision:1,root:10,moves:["e4"],fen:afterE4.fen,startFen:DEFAULT_POSITION,eligible:5000,delayMs:3000};
  try {
    const diagnostics=await shadow.doctor() as {routes:Array<{state:string;workerBootId:string}>};
    assert.deepEqual(diagnostics.routes.map(r=>r.state),["verified","verified"]);
    assert.equal(diagnostics.routes[0].workerBootId,diagnostics.routes[1].workerBootId);
    assert.equal((await call("/v1/status")).data.fence,"1");
    shadow.enable(true);
    await until(s=>s.owner==="prod" && shadow.status.state==="awaiting-authority");
    assert.equal((await call("/v1/status")).data.actual.phase,"off");
    shadow.set(raw);
    const a=await until(s=>s.actual.progress?.depth>0 && BigInt(s.acknowledged)>0n);
    const search=a.actual.segment.searchId;
    shadow.set({...raw,root:11});
    await until(s=>s.desired.authorityRootId===11);
    drop();
    const b=await until(s=>shadow.status.path===1 && shadow.status.state==="recording" && BigInt(s.revision)>2n);
    assert.equal(b.actual.segment.searchId,search);
    assert.equal(b.workerBootId,a.workerBootId);
    assert.equal(b.actual.segment.engineGeneration,a.actual.segment.engineGeneration);
    const corrected=position({...afterE4,movesUci:["d2d4"]});
    shadow.set({...raw,root:12,revision:2,fen:corrected.fen,moves:["d4"]});
    const c=await until(s=>s.actual.segment?.positionKey===corrected.positionKey);
    assert.notEqual(c.actual.segment.searchId,search);
    shadow.set("idle"); await until(s=>s.actual.phase==="off");
    await shadow.close();
    const db=new DatabaseSync(archive,{readOnly:true});
    try {
      assert.ok(Number(db.prepare("SELECT count(*) n FROM observations WHERE search=?").get(search)!.n)>0);
      assert.equal(db.prepare("SELECT count(*) n FROM bindings").get()!.n,3);
      assert.equal(db.prepare("SELECT count(*) n FROM gaps").get()!.n,0);
    } finally {db.close();}
    const staleArchive=join(dir,"older-receiver.sqlite");
    writeFileSync(file,JSON.stringify({...install,archive:staleArchive,endpoints:[endpoint]}));
    shadow.enable(true);
    await until(()=>shadow.status.reason==="HISTORY_GAP");
    await shadow.close();
    const stale=new DatabaseSync(staleArchive,{readOnly:true});
    try {
      const detail=stale.prepare("SELECT details FROM gaps WHERE reason='worker-resnapshot'").get();
      assert.equal(JSON.parse(String(detail?.details)).actual.phase,"off");
      assert.equal(stale.prepare("SELECT count(*) n FROM streams").get()!.n,0);
    } finally {stale.close();}
    writeFileSync(file,JSON.stringify({...install,workerId:"different",endpoints:[endpoint]}));
    shadow.enable(true);
    await until(()=>shadow.status.reason==="WORKER_IDENTITY");
    assert.equal((await call("/v1/status")).data.owner,undefined);
  } finally {await shadow.close();drop();}
});

test("streamer CLI doctor uses the actual director API and authenticates to an idle worker", {
  skip: !process.env.ANALYSIS_TEST_CHESSCTL, timeout:30000
}, async t=>{
  const {createBroadcastServer}=await import("../src/server/http.js");
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {promisify}=await import("node:util");
  const {execFile}=await import("node:child_process");
  const {dir,port,config,call}=await worker(t,"deep");
  const cap=(await call("/v1/capabilities")).data;
  await build({entryPoints:["src/analysis/director/shadow-thread.ts"],bundle:true,platform:"node",format:"esm",outfile:join(dir,"shadow-thread.mjs")});
  const file=join(dir,"client.json");
  writeFileSync(file,JSON.stringify({version:1,coordinatorId:"prod",workerId:"compute",journalId:cap.journalId,
    analysisProfileId:cap.analysisProfileId,ca:config.ca,cert:join(dir,"director.crt"),key:join(dir,"director.key"),
    archive:join(dir,"archive.sqlite"),endpoints:["https://127.0.0.1:"+await port()]}));
  const app=createBroadcastServer({dbPath:":memory:",publicDir:dir,autoSelectGame:false,
    shadow:new ShadowAnalysis(file,pathToFileURL(join(dir,"shadow-thread.mjs")))});
  try {
    app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
    const env={...process.env,CHESS_DIRECTOR_BASE_URL:"http://127.0.0.1:"+(app.server.address() as AddressInfo).port};
    const result=await promisify(execFile)("python3",[process.env.ANALYSIS_TEST_CHESSCTL!,"analysis","doctor"],{env});
    const data=JSON.parse(result.stdout);
    assert.equal(data.verified,true);assert.deepEqual(data.workerChecks,[{route:"preferred",state:"verified"}]);
    assert.equal(data.director.state,"disabled");assert.equal((await call("/v1/status")).data.actual.phase,"off");
    assert.equal((await call("/v1/status")).data.owner,undefined);
  } finally {await app.close();}
});
