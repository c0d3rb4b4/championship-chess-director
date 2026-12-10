import test from "node:test";
import assert from "node:assert/strict";
import {digest} from "../src/analysis/contracts.js";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync, copyFileSync, chmodSync } from "node:fs";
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
import { ShadowArchive } from "../src/analysis/director/archive.js";
import { ShadowCoordinator } from "../src/analysis/director/shadow.js";
import { repairWorkerGeneration } from "../src/analysis/journal-repair.js";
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

async function worker(t: import("node:test").TestContext, role: "local" | "deep", managed = false) {
  const dir = mkdtempSync(join(tmpdir(), "native-worker-tls-"));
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
  const maintenance = (mode: "running" | "paused" | "inhibited") => {
    const path = config.maintenanceState!;
    const temporary = path + ".tmp";
    writeFileSync(temporary, JSON.stringify({version: 1, workerId: config.workerId, generation: "d".repeat(32),
      enabled: mode !== "inhibited", paused: mode === "paused"}), {mode: 0o600});
    renameSync(temporary, path);
  };
  if (managed) {
    config.maintenanceState = join(dir, "maintenance.json");
    config.maintenanceReady = join(dir, "ready.json");
    config.maintenanceRelease = "fixture";
    maintenance("paused");
  }
  let service = await start(config);
  t.after(async () => { try { await service.close(); } finally { rmSync(dir,{recursive:true,force:true}); } });
  async function port() {
    const server = service.listeners[0];
    if (!server.listening) await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }
  async function open(path: string, method = "GET", data?: unknown, principal = "director", servername?: string) {
    const connection = { headers: data ? {"content-length": Buffer.byteLength(JSON.stringify(data))} : {}, hostname: "127.0.0.1", port: await port(), path, method, ca: cert("ca"), servername,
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
  return {open, call, port, dir, config, maintenance, async reboot(whileStopped?: () => void) { await service.close(); whileStopped?.(); service = await start(config); }};
}

test("managed pause persists, retains the started engine and resumes only the fenced assignment", {timeout: 20_000}, async t => {
  const {call, config, maintenance} = await worker(t, "deep", true);
  const { journalId, analysisProfileId, workerBootId } = (await call("/v1/capabilities")).data;
  const readiness = JSON.parse(readFileSync(config.maintenanceReady!, "utf8"));
  assert.deepEqual([readiness.protocol, readiness.workerBootId, readiness.journalId], [1, workerBootId, journalId]);
  const who = {protocolVersion: 1, journalId, coordinatorId: "prod", incarnationId: "fixture"};
  const lease = (await call("/v1/leases", "POST", who)).data;
  const guard = {...who, leaseId: lease.leaseId, fence: lease.fence};
  const history = {variant: "standard", history: "full", startFen: DEFAULT_POSITION, movesUci: ["e2e4"]} as const;
  const {fen, positionKey} = position(history);
  const desired = {role: "deep", state: "running", revision: "1", gameIdentity: "fixture", selectionEpoch: 1,
    mainlineRevision: 1, authorityRootId: 1, position: {...history, fen, positionKey},
    analysisProfileId, options: {threads: 1, hashMiB: 16, multiPv: 1}, limit: {kind: "infinite"}};
  const route = "/v1/slots/deep/assignment";
  assert.equal((await call(route, "PUT", {...guard, expectedRevision: "0", commandId: "assigned", desired})).status, 200);
  const status = async () => (await call("/v1/status")).data;
  assert.equal((await status()).maintenancePaused, true);
  assert.equal((await status()).actual.phase, "off");
  const until = async (predicate: (state: Awaited<ReturnType<typeof status>>) => boolean) => {
    for (let i = 0; i < 120; i++) {
      const value = await status();
      if (predicate(value)) return value;
      await sleep(25);
    }
    throw Error("Worker state did not converge");
  };
  maintenance("running");
  const running = await until(s => s.actual.phase === "searching");
  maintenance("paused");
  await until(s => s.maintenancePaused && s.actual.phase === "idle");
  maintenance("running");
  const resumed = await until(s => s.actual.phase === "searching" && s.actual.segment.searchId !== running.actual.segment.searchId);
  assert.equal(resumed.actual.segment.engineGeneration, running.actual.segment.engineGeneration);
  maintenance("inhibited");
  await until(s => s.maintenanceInhibited && s.actual.phase === "off");
  assert.equal((await call(route, "PUT", {...guard, expectedRevision: "1", commandId: "inhibited",
    desired: {...desired, revision: "2"}})).status, 503);
});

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
  const allocation = (action: string, rev: number, principal = "director") =>
    call("/v1/slots/local/" + action, "POST", {...who, leaseId: lease.leaseId, fence: lease.fence,
      workerBootId: boot, expectedDemandSetRevision: String(rev)}, principal);
  assert.equal((await call(route, "PUT", cmd(1,[d]))).data.error, "ALLOCATION_PARKED");
  assert.equal((await allocation("arm",0,"diagnostic")).status,403);
  assert.equal((await allocation("arm",1)).data.error,"REVISION_CONFLICT");
  assert.equal((await allocation("arm",0)).data.localParked,false);
  const first = cmd(1, [d, {...d, id: "also"}]);
  assert.equal((await call(route, "PUT", first, "diagnostic")).status, 403);
  assert.equal((await call("/v1/slots/deep/assignment", "PUT", first)).status, 404);
  assert.equal((await call(route, "PUT", first)).status, 200);
  const live = await statusUntil(s => s.queue.demands[0]?.view?.sample);
  assert.equal((await allocation("park",1)).data.error,"ALLOCATION_BUSY");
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
  assert.equal((await allocation("arm",3)).data.localParked,false);
  assert.equal((await call(route, "PUT", cmd(4, [d], "paused"))).status, 200);
  const restored = (await call("/v1/status")).data;
  const view = restored.queue.demands[0].view;
  assert.equal(view.sample.segment.searchId, segment.searchId); assert.ok(view.cached && view.sample.eventSeq);
  assert.equal(view.nodes, idle.queue.demands[0].view.nodes); assert.equal(view.spentMs, idle.queue.demands[0].view.spentMs);
  assert.equal(view.currentDepth, undefined);
  assert.equal((await call(route, "PUT", cmd(5, [{...d, mainlineRevision: 2}], "paused"))).status, 200);
  assert.equal((await call("/v1/status")).data.queue.demands[0].view.sample, undefined);
  assert.equal((await call(route, "PUT", cmd(6, [], "idle"))).status,200);
  await statusUntil(s => s.actual.phase === "off");
  assert.equal((await allocation("park",5)).data.error,"REVISION_CONFLICT");
  const proof = (await allocation("park",6)).data;
  assert.equal(proof.workerBootId,boot); assert.equal(proof.fence,lease.fence); assert.equal(proof.localParked,true);
  assert.equal((await allocation("arm",6)).data.error,"STALE_FENCE");
  assert.equal((await call("/v1/status")).data.owner,undefined);
  await reboot();
  const parked=(await call("/v1/status")).data;
  assert.equal(parked.localParked,true);
  boot = parked.workerBootId;
  lease=(await call("/v1/leases","POST",who)).data;
  assert.equal((await call(route,"PUT",cmd(7,[d]))).data.error,"ALLOCATION_PARKED");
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
    const projected:import("../src/analysis/director/projection.js").DeepProjection[]=[];
    const receipts=new Map<string,import("../src/analysis/director/projection-recovery.js").ProjectionEvidence>();
    shadow.reconcileProjections=q=>({token:q.token,rows:q.phase==="archive"?
      q.rows.map(r=>receipts.get(r.id)??{...r,disposition:null}):
      [...receipts.values()].filter(r=>r.id>q.after).sort((a,b)=>a.id.localeCompare(b.id)).slice(0,32)});
    shadow.receiveProjection = item=>{projected.push(item);receipts.set(item.id,{id:item.id,fingerprint:digest([item]),disposition:"accepted"});return "accepted";};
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
    await until(()=>projected.some(p=>p.binding.authorityRootId===11 && p.search===search && p.row.whiteScore.bound==="exact"));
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

test("director transfers the local allocation across real children, restart and failed reconciliation", async t => {
  const {config,dir,port,call,reboot}=await worker(t,"local");
  const {Store}=await import("../src/server/store.js");
  const {LegacyStockfish}=await import("../src/server/legacy-stockfish.js");
  const {transferLocal}=await import("../src/server/local-transfer.js");
  const path=join(dir,"director.sqlite");
  let store=new Store(path), pool=new LegacyStockfish(true,store);
  t.after(()=>store.close());
  const cap=(await call("/v1/capabilities")).data;
  const connection={version:1 as const, coordinatorId:"prod",workerId:cap.workerId,journalId:cap.journalId,
    analysisProfileId:cap.analysisProfileId, endpoints:["https://127.0.0.1:"+await port()], archive:path,
    ca:config.ca,cert:join(dir,"director.crt"),key:join(dir,"director.key")};
  const transfer=(target:"native"|"legacy"|"none")=>transferLocal(store,pool,connection,store.localExecution().revision,target,AbortSignal.timeout(5000));
  const child=pool.launch()!; await once(child,"message");
  // A child owned by a different still-live director holds an OS lock, even if this
  // director's registry is empty. A recovered intent must not assume that child died.
  const stale=new LegacyStockfish(true,store);
  const orphan=stale.launch()!; await once(orphan,"message");
  try { await assert.rejects(transfer("native"),/locked/); }
  finally { await stale.drain(); }
  assert.equal(pool.count,0); assert.equal(store.localExecution().owner,"none");
  assert.equal(store.localExecution().target,"native");
  store.close(); store=new Store(path); pool=new LegacyStockfish(true,store);
  assert.equal(pool.launch(),undefined);
  assert.equal((await transfer("native")).owner,"native");
  assert.equal(pool.launch(),undefined);
  // Persisted native owner survives director restart. A stale transition cannot supersede it.
  store.close(); store=new Store(path); pool=new LegacyStockfish(true,store);
  assert.equal(pool.launch(),undefined);
  await assert.rejects(transferLocal(store,pool,connection,0,"legacy",AbortSignal.timeout(3000)),/STALE_LOCAL_TRANSFER/);
  assert.equal((await transfer("legacy")).owner,"legacy");
  const resumed=pool.launch()!; await once(resumed,"message"); await pool.drain();
  await transfer("native");
  await reboot(); connection.endpoints=["https://127.0.0.1:"+await port()];
  assert.equal((await transfer("legacy")).owner,"legacy");
  assert.notEqual(store.localExecution().boot,cap.workerBootId);
});

test("chessctl rehearses and reverses a local owner transfer through the live director API", {
  skip: !process.env.ANALYSIS_TEST_CHESSCTL, timeout:30000
}, async t=>{
  const {createBroadcastServer}=await import("../src/server/http.js");
  const {promisify}=await import("node:util");
  const {execFile}=await import("node:child_process");
  const {dir,port,config,call}=await worker(t,"local");
  const cap=(await call("/v1/capabilities")).data;
  const app=createBroadcastServer({dbPath:join(dir,"director.db"),publicDir:dir,autoSelectGame:false,
    localRehearsal:{version:1,coordinatorId:"prod",workerId:cap.workerId,journalId:cap.journalId,
      analysisProfileId:cap.analysisProfileId,endpoints:["https://127.0.0.1:"+await port()],
      ca:config.ca,key:join(dir,"director.key"),cert:join(dir,"director.crt")}});
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  t.after(()=>app.close());
  const base="http://127.0.0.1:"+(app.server.address() as AddressInfo).port;
  const env={...process.env,CHESS_DIRECTOR_BASE_URL:base,HOME:dir};
  const cli=async (...args:string[])=>JSON.parse((await promisify(execFile)("python3",[
    process.env.ANALYSIS_TEST_CHESSCTL!,"analysis",...args],{env})).stdout);
  assert.equal((await cli("owner")).owner,"legacy");
  assert.equal((await cli("transfer","native","--expected-revision","0")).revision,2);
  await assert.rejects(cli("transfer","legacy","--expected-revision","0"));
  assert.equal((await (await fetch(base+"/api/operator/analysis")).json()).localExecutionOwner,"native");
  // Exercise rollback with a real warm process, not merely a released lease or an empty service.
  const identity={protocolVersion:1,coordinatorId:"prod",journalId:cap.journalId,incarnationId:"rehearsal-demand-owner"};
  const lease=(await call("/v1/leases","POST",identity)).data;
  const guard={...identity,leaseId:lease.leaseId,fence:lease.fence};
  assert.equal((await call("/v1/slots/local/arm","POST",{...guard,workerBootId:cap.workerBootId,
    expectedDemandSetRevision:lease.revision})).status,200);
  const history={variant:"standard",history:"full",startFen:DEFAULT_POSITION,movesUci:["e2e4"]} as const;
  const {fen,positionKey}=position(history);
  assert.equal((await call("/v1/slots/local/demands","PUT",{...guard,commandId:"live",expectedDemandSetRevision:lease.revision,
    desired:{state:"running",workerBootId:cap.workerBootId,demandSetRevision:String(BigInt(lease.revision)+1n),
      schedulingPolicy:"v1",resourceProfileId:cap.analysisProfileId,demands:[
        {id:"alternatives",gameIdentity:"round",selectionEpoch:1,authorityRootId:1,mainlineRevision:1,
          purpose:"live-alternatives",priority:"live-alternatives",multiPv:2,position:{...history,fen,positionKey},budget:{kind:"infinite"}}]}})).status,200);
  let phase;
  for(let i=0;i<100;i++){phase=(await call("/v1/status")).data.actual.phase;if(phase==="searching")break;await sleep(25);}
  assert.equal(phase,"searching");
  await assert.rejects(cli("transfer","legacy","--expected-revision","2")); // the active lease prevents rollback
  assert.deepEqual(await cli("owner"),{state:"confirmed",owner:"none",target:"legacy",revision:3,rehearsalConfigured:true});
  assert.equal((await call("/v1/leases/"+lease.leaseId,"DELETE",guard)).status,200);
  assert.equal((await cli("transfer","legacy","--expected-revision","3")).owner,"legacy");
  const after=(await call("/v1/status")).data;
  assert.equal(after.localParked,true); assert.equal(after.actual.phase,"off"); assert.equal(after.owner,undefined);
});

test("director death after the fenced park receipt leaves no owner until a new transfer commits", async t=>{
  const {spawn}=await import("node:child_process");
  const {Store}=await import("../src/server/store.js");
  const {LegacyStockfish}=await import("../src/server/legacy-stockfish.js");
  const {transferLocal}=await import("../src/server/local-transfer.js");
  const {dir,port,config,call}=await worker(t,"local"), path=join(dir,"director.db");
  const cap=(await call("/v1/capabilities")).data;
  const c={version:1 as const,coordinatorId:"prod",workerId:cap.workerId,journalId:cap.journalId,
    analysisProfileId:cap.analysisProfileId,endpoints:["https://127.0.0.1:"+await port()],
    ca:config.ca,key:join(dir,"director.key"),cert:join(dir,"director.crt")};
  const script=`
    import {Store} from "./src/server/store.ts";
    import {LegacyStockfish} from "./src/server/legacy-stockfish.ts";
    import {transferLocal} from "./src/server/local-transfer.ts";
    const store=new Store(process.argv[1]);
    store.finishLocalTransfer=()=>process.kill(process.pid,"SIGKILL");
    await transferLocal(store,new LegacyStockfish(true,store),JSON.parse(process.argv[2]),0,"native",AbortSignal.timeout(5000));`;
  const processUnderTest=spawn(process.execPath,["--import","tsx","--input-type=module","-e",script,path,JSON.stringify(c)],{stdio:"ignore"});
  const [code,signal]=await once(processUnderTest,"exit");
  assert.equal(code,null); assert.equal(signal,"SIGKILL");
  const store=new Store(path),pool=new LegacyStockfish(true,store);
  try {
    assert.equal(pool.launch(),undefined);
    assert.equal(store.localExecution().target,"native");
    const parked=(await call("/v1/status")).data;
    assert.equal(parked.localParked,true); assert.equal(parked.owner,undefined);
    const result=await transferLocal(store,pool,c,store.localExecution().revision,"legacy",AbortSignal.timeout(5000));
    assert.equal(result.owner,"legacy"); assert.equal(result.target,null);
  } finally {store.close();}
});

test("director demand thread sends one live job, coalesced children and independent replay rows through authenticated local queue", {timeout:30000}, async t=>{
  const {Chess}=await import("chess.js");
  const {Store}=await import("../src/server/store.js");
  const {LegacyStockfish}=await import("../src/server/legacy-stockfish.js");
  const {transferLocal}=await import("../src/server/local-transfer.js");
  const {LocalAnalysisRunner}=await import("../src/server/local-analysis.js");
  const {dir,port,config,call}=await worker(t,"local"), path=join(dir,"director.sqlite");
  const cap=(await call("/v1/capabilities")).data;
  const c={version:1 as const,coordinatorId:"prod",workerId:cap.workerId,journalId:cap.journalId,
    analysisProfileId:cap.analysisProfileId,endpoints:["https://127.0.0.1:"+await port()],ca:config.ca,
    key:join(dir,"director.key"),cert:join(dir,"director.crt")};
  await build({entryPoints:["src/analysis/director/local-thread.ts"],bundle:true,platform:"node",format:"esm",outfile:join(dir,"local-thread.mjs")});
  const store=new Store(path),pool=new LegacyStockfish(true,store);
  const runner=new LocalAnalysisRunner(path,c,pathToFileURL(join(dir,"local-thread.mjs")));
  const deep=await worker(t,"deep");
  const deepCap=(await deep.call("/v1/capabilities")).data;
  const archive=join(dir,"central.sqlite"), file=join(dir,"deep.json");
  const deepInstall={...c,workerId:deepCap.workerId,journalId:deepCap.journalId,analysisProfileId:deepCap.analysisProfileId,
    endpoints:["https://127.0.0.1:"+await deep.port()],ca:deep.config.ca,key:join(deep.dir,"director.key"),
    cert:join(deep.dir,"director.crt"),archive};
  writeFileSync(file,JSON.stringify(deepInstall));
  await build({entryPoints:["src/analysis/director/shadow-thread.ts"],bundle:true,platform:"node",format:"esm",outfile:join(dir,"shadow-thread.mjs")});
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {DatabaseSync}=await import("node:sqlite");
  const shadow=new ShadowAnalysis(file,pathToFileURL(join(dir,"shadow-thread.mjs")));
  runner.onNeeds=needs=>shadow.setNeeds(needs);
  shadow.reconcileProjections=q=>store.reconcileProjections(q);
  shadow.attachLocal(c,state=>runner.recorded(state));
  shadow.enable(true);
  async function until(f:(s:any)=>boolean){for(let i=0;i<250;i++){const s=(await call("/v1/status")).data;if(f(s))return s;await sleep(30);}assert.fail(JSON.stringify(runner.status));}
  try{
    const b=new Chess(); b.move("e4");
    const live={identity:"bound",epoch:1,revision:1,root:2,eligible:100,delayMs:0,startFen:DEFAULT_POSITION,moves:["e4"],fen:b.fen()};
    // Persist a real authority anchor so both recorder threads can use the same release gate.
    store.selectGame("take",0,"real","bound");store.sessionDelay(1,0);
    live.root=store.feedEvent(1,"bound","authority",null,100,100,null,{interrupted:false,position:{
      startFen:DEFAULT_POSITION,moves:live.moves,actual:{fen:live.fen},revision:1,summary:{result:null}}} as any);
    let delivered:import("../src/analysis/director/projection.js").LocalAlternativesProjection|undefined;
    const {isAlternatives}=await import("../src/analysis/director/projection.js");
    const scores=new Map<string,import("../src/analysis/director/scene-projection.js").SceneProjection>();
    shadow.receiveProjection=item=>{
      const frame="kind" in item && item.kind==="local-scene-score" ? item : undefined;
      const result=store.receiveRootProjection(item,Date.now(),true,!!frame && shadow.matchesScene(frame.scope,frame.purpose==="replay"));
      if(frame && result==="accepted") scores.set(frame.purpose,frame);
      if(isAlternatives(item) && result==="accepted") delivered=item;
      return result;
    };
    const child=b.move("e5");
    const scene={root:live,scene:"pv",index:1,candidates:["e5","illegal"],frames:[{fen:live.fen,san:"e4"},{fen:child.after,san:"e5"}]};
    runner.set({live,scene});
    assert.equal((await call("/v1/status")).data.localParked,true);
    await transferLocal(store,pool,c,0,"native",AbortSignal.timeout(5000));
    const s=await until(s=>s.queue.demands.length===3 && s.queue.dispatch);
    shadow.set(live);
    await until(s=>BigInt(s.acknowledged)>0n && BigInt(shadow.status.cursor??0)>0n);
    if(cap.profile.binarySha256==="af67e5f96d92cf6a730f89291ea439ba90ca5bf7921e5d740d79ccfc4584bc92") {
      await until(()=>!!delivered);
      assert.equal(delivered!.set.rows.length,2);
      assert.equal(delivered!.boot,cap.workerBootId);
      assert.deepEqual(store.analysisAt(live.root,Date.now()),{});
      await until(()=>runner.alternativesPermits().some(q=>store.retainedAlternatives(q,Date.now())?.search===delivered!.search));
    }
    await until(()=>scores.has("candidate") && scores.has("variation"));
    assert.equal(scores.get("candidate")!.job,scores.get("variation")!.job);
    assert.notEqual(scores.get("candidate")!.demand,scores.get("variation")!.demand);
    const read=(purpose:string)=>runner.readPermits().filter(q=>q.purpose===purpose).map(q=>store.retainedScene(q,Date.now())).find(Boolean);
    await until(()=>!!read("candidate") && !!read("variation"));
    assert.equal(read("candidate")!.binding.positionKey,read("variation")!.binding.positionKey);
    // Live-only admission must refresh its read grant even during a long think.
    // Refreshing the replacement revision cannot restart the unchanged search.
    runner.set({live});
    const only=await until(s=>s.queue.demands.length===1 && s.actual.phase==="searching" && runner.alternativesPermits().length===1);
    const singleRevision=only.revision, singleSearch=only.actual.segment.searchId, since=runner.alternativesPermits()[0].sinceRevision;
    await until(s=>s.revision!==singleRevision);
    assert.equal((await call("/v1/status")).data.actual.segment.searchId,singleSearch);
    assert.equal(runner.alternativesPermits()[0].sinceRevision,since);
    runner.set({live,scene});
    await until(s=>s.queue.demands.length===3 && runner.readPermits().length>0);
    const revision=(await call("/v1/status")).data.revision;
    for(let i=0;i<100;i++)runner.set({live,scene});
    await sleep(200);assert.equal((await call("/v1/status")).data.revision,revision);
    runner.set({live:{...live,root:3},scene:{...scene,root:{...live,root:3}}});
    assert.deepEqual(runner.readPermits(),[]);
    assert.deepEqual(runner.alternativesPermits(),[]);
    await until(s=>s.revision!==revision);
    const page=(await call("/v1/history?journalId="+cap.journalId+"&after=0&limit=1000")).data;
    const rows=page.entries.findLast((e:any)=>e.event.kind==="demands").event.desired.demands;
    assert.equal(rows.find((d:any)=>d.purpose==="candidate").jobId,rows.find((d:any)=>d.purpose==="variation").jobId);
    assert.equal(rows.find((d:any)=>d.purpose==="candidate").position.fen,child.after);
    assert.notEqual(rows.find((d:any)=>d.purpose==="live-alternatives").position.positionKey,rows[0].position.positionKey);
    const archived={...live,identity:"prior",moves:["e4","e5"],fen:child.after};
    archived.root=store.feedEvent(0,archived.identity,"archive",null,100,100,null,{interrupted:false,position:{
      startFen:DEFAULT_POSITION,moves:archived.moves,actual:{fen:archived.fen},revision:1,summary:{result:"1-0"}}} as any);
    const replayNeed={archive:true as const,root:archived,scene:"archive-"+archived.root,ply:0,fen:DEFAULT_POSITION};
    runner.set({live:"idle",replay:replayNeed});
    await until(()=>scores.has("replay"));
    await until(()=>!!read("replay"));
    assert.equal(read("replay")!.frame,0);
    assert.equal(read("candidate"),undefined);
    assert.equal(scores.get("replay")!.archive,true);
    assert.equal(scores.get("replay")!.frame,0);
    assert.equal(scores.get("variation")!.frame,1);
    assert.equal(scores.get("candidate")!.move,"e7e5");
    assert.notEqual(scores.get("candidate")!.binding.positionKey,scores.get("replay")!.binding.positionKey);
    await until(s=>s.queue.demands.length===1 && s.queue.demands[0].view?.sample?.segment.positionKey===position({
      variant:"standard",history:"full",startFen:DEFAULT_POSITION,movesUci:[]}).positionKey);
    // Read a consistent snapshot while the real recorder owns the source archive.
    // Derive the replay key from the director input independently of the worker PV.
    const replayRows=(await import("../src/analysis/director/local-needs.js")).demandRows({live:"idle",
      replay:replayNeed});
    const replay=replayRows[0];
    const source=new DatabaseSync(archive,{readOnly:true});
    try {
      const state=await until(s=>s.queue.demands[0]?.view?.sample &&
        !!source.prepare("SELECT 1 FROM local_sample_refs WHERE worker=? AND position_key=? AND kind='scalar' LIMIT 1").get(c.workerId,replay.position.positionKey));
      const copy=join(dir,"archive-snapshot");
      source.prepare("VACUUM INTO ?").run(copy);
      const {ShadowArchive}=await import("../src/analysis/director/archive.js");
      const history=new ShadowArchive(copy,c.coordinatorId);
      try {
        const sample=history.localResult({node:cap.profile,worker:c.workerId,journal:c.journalId,
          boot:cap.workerBootId,fence:state.fence,revision:state.revision,workerNow:state.workerMonotonicMs,
          receivedThrough:Date.now(),authority:replay,purpose:replay.purpose,sceneId:replay.sceneId,
          demandId:replay.id,positionKey:replay.position.positionKey});
        assert.ok(sample?.sample.row.pv.length);
        assert.equal(sample.sample.segment.positionKey,replay.position.positionKey);
        assert.notEqual(sample.sample.segment.positionKey,rows.find((d:any)=>d.purpose==="candidate").position.positionKey);
      } finally {history.close();}
    } finally {source.close();}
    runner.set({live:"paused"});
    await until(s=>s.queue.demands.length===0 && s.actual.phase==="off" && !s.owner);
    assert.equal(pool.launch(),undefined);
    await until(s=>shadow.localStatus?.cursor===s.recording.last);
    await shadow.close();
    const central=new DatabaseSync(archive,{readOnly:true});
    try {
      assert.equal(central.prepare("SELECT count(*) n FROM streams").get()!.n,2);
      const cursor=central.prepare("SELECT cursor FROM streams WHERE worker=? AND journal=?").get(c.workerId,c.journalId)!.cursor;
      assert.ok(BigInt(String(cursor))>=BigInt((await call("/v1/status")).data.acknowledged));
      assert.ok(central.prepare("SELECT 1 FROM observations WHERE worker=? AND search IS NOT NULL").get(c.workerId));
      assert.equal(central.prepare("SELECT count(*) n FROM gaps").get()!.n,0);
      const observed=central.prepare("SELECT seq,payload FROM observations WHERE worker=? AND json_extract(payload,'$.kind')='line' LIMIT 1").get(c.workerId)!;
      const latest=central.prepare("SELECT json_extract(payload,'$.revision') rev FROM observations WHERE worker=? AND json_extract(payload,'$.kind')='demands' ORDER BY length(seq) DESC,seq DESC LIMIT 1").get(c.workerId)!;
      const {ShadowArchive}=await import("../src/analysis/director/archive.js");
      const history=new ShadowArchive(archive,c.coordinatorId);
      try {
        const line=JSON.parse(String(observed.payload));
        const initial=history.localLineage(c.workerId,c.journalId,String(observed.seq),line.demandSetRevision);
        assert.ok(initial?.origin.length && initial.members.length);
        const detached=history.localLineage(c.workerId,c.journalId,String(observed.seq),String(latest.rev));
        assert.deepEqual(detached?.members,[]);
        assert.deepEqual(initial.origin,detached?.origin);
        assert.equal(initial.firstReceipt,detached?.firstReceipt);
      } finally {history.close();}
    } finally {central.close();}
    writeFileSync(file,JSON.stringify({...deepInstall,archive:join(dir,"restored.sqlite")}));
    shadow.enable(true);
    await until(()=>shadow.localStatus?.reason==="HISTORY_GAP");
    assert.equal((await call("/v1/status")).data.owner,undefined);
  }finally{await shadow.close();await runner.close();store.close();}
});

test("deep coordinator checks repaired genesis over authenticated HTTPS before acquiring a lease", {timeout:30000}, async t => {
  const {call,dir,config,port,reboot} = await worker(t,"deep");
  const original = (await call("/v1/capabilities")).data;
  const central = new ShadowArchive(join(dir,"repair-archive.sqlite"),"prod");
  try {
    const journalId = original.journalId, workerId = config.workerId;
    const synthetic = ["1","2"].map(eventSeq=>({entry:{workerId,journalId,eventSeq,event:{kind:"fixture"}},receipt:Number(eventSeq)}));
    central.ingest(workerId,journalId,synthetic);
    let repair!: ReturnType<typeof repairWorkerGeneration>;
    await reboot(()=>{
      const backupSha256 = createHash("sha256").update(readFileSync(config.journal)).digest("hex");
      const target = join(dir,"replacement.sqlite");
      repair = repairWorkerGeneration(config.journal,target,{workerId,previousJournalId:journalId,backupSha256,
        expectedDirectorCursor:"2",incidentId:"loopback-rehearsal"});
      config.journal = target;
    });
    const c = {version:1 as const,coordinatorId:"prod",workerId,journalId:repair.journalId,analysisProfileId:original.analysisProfileId,
      endpoints:["https://127.0.0.1:"+await port()],archive:join(dir,"repair-archive.sqlite"),
      key:join(dir,"director.key"),cert:join(dir,"director.crt"),ca:config.ca};
    let notifyBlocked!: (reason: string | undefined) => void;
    const blocked = new Promise<string | undefined>(resolve=>{notifyBlocked=resolve;});
    const before = new ShadowCoordinator(c,central,status=>{
      if(status.state==="blocked") notifyBlocked(status.reason);
    });
    const timeout = AbortSignal.timeout(5000);
    try {
      await Promise.race([blocked,new Promise<never>((_,reject)=>{
        timeout.addEventListener("abort",()=>reject(Error("Generation was not rejected")),{once:true});
      })]).then(reason=>assert.equal(reason,"HISTORY_GAP"));
      assert.equal((await call("/v1/status")).data.owner,undefined);
      assert.equal(central.cursor(workerId,repair.journalId),"0");
    } finally { await before.close(); }
    central.authorizeGeneration(repair);
    const coordinator = new ShadowCoordinator(c,central,()=>{});
    try {
      let status;
      for(let i=0;i<200;i++) {
        status = (await call("/v1/status")).data;
        if(status.acknowledged!=="0") break;
        await sleep(20);
      }
      assert.equal(status?.owner,"prod");
      assert.ok(BigInt(status!.acknowledged)>=1n);
      assert.equal(central.cursor(workerId,journalId),"2");
      assert.ok(BigInt(central.cursor(workerId,repair.journalId))>=1n);
      assert.equal((await call("/v1/history?journalId="+journalId+"&after=0")).status,409);
    } finally { await coordinator.close(); }
  } finally { central.close(); }
});
