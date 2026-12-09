import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { DEFAULT_POSITION } from "chess.js";
import { counter, installation, position, profileId, searchLimit, type Limit, type Search } from "../src/analysis/contracts.js";
import { approvedEngine, NativeEngine, type EngineEvent, type Segment } from "../src/analysis/engine.js";
import { CandidateSets, parseInfo } from "../src/analysis/observations.js";
import { LocalQueue, schedulingV1, type Demand } from "../src/analysis/local-queue.js";
import { LocalSlot } from "../src/analysis/local-slot.js";

const node = installation({ role: "local", threads: 2, hashMiB: 64, binarySha256: "a".repeat(64), engineName: "Stockfish test" });
const infinite: Limit = { kind: "infinite" };
const root = (...movesUci: string[]) => position({ variant: "standard", history: "full", startFen: DEFAULT_POSITION, movesUci });
const white = root(), black = root("e2e4");
const demand = (id: string, pos = white, extras: Partial<Demand> = {}): Demand => ({
  id, binding: "round-1", position: pos, multiPv: 1, purpose: "variation", priority: "visible", budget: infinite, ...extras,
});
const asSearch = (s: Search | string) => { assert.equal(typeof s, "object"); return s as Search; };
const segment = (s: Search, id: string): Segment => ({ jobId: s.jobId, binding: s.binding, multiPv: s.multiPv,
  positionKey: s.position.positionKey, analysisProfileId: profileId(node, s.multiPv, s.budget), searchId: id, engineGeneration: "one" });

test("canonical root replays strict UCI, counters, promotions, en passant and castling, and distinguishes history", () => {
  const a = root("g1f3", "g8f6", "f3g1", "f6g8"), b = root("b1c3", "b8c6", "c3b1", "c6b8");
  assert.equal(a.fen, b.fen);
  assert.notEqual(a.positionKey, b.positionKey);
  assert.deepEqual(position(a, a), a);
  assert.throws(() => position(a, b), /supplied root/);
  assert.notEqual(position({ ...a, history: "from-fen" }).positionKey, a.positionKey);
  assert.throws(() => position({ ...white, startFen: DEFAULT_POSITION + "extra" }));
  for (const move of ["e2e4q", "e4", "e2e5", "e2e4\nstop"]) assert.throws(() => root(move));
  assert.ok(root("e2e4", "a7a6", "e4e5", "d7d5").legalMoves.includes("e5d6"));
  assert.ok(root("e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "e1g1").fen.includes(" b kq "));
  assert.ok(position({ ...white, startFen: "8/1P5k/8/8/8/8/8/K7 w - - 0 1", movesUci: ["b7b8n"] }).terminal);
  assert.throws(() => position({ ...white, movesUci: Array(4097).fill("e2e4") }));
  const cycle = ["g1f3", "g8f6", "f3g1", "f6g8"];
  assert.equal(root(...cycle, ...cycle).terminal, false); // Claimable threefold, still playable.
  assert.equal(root(...cycle, ...cycle, ...cycle, ...cycle).terminal, true);
  assert.throws(() => root(...cycle, ...cycle, ...cycle, ...cycle, "e2e4"));
});

test("immutable profile separates budgets, MultiPV, native builds and installation ceilings", async () => {
  const id = profileId(node, 1, infinite);
  assert.notEqual(profileId(node, 2, infinite), id);
  const otherArch = installation({ ...node, architecture: node.architecture === "arm64" ? "x64" : "arm64" });
  assert.notEqual(profileId(otherArch, 1, infinite), id);
  await assert.rejects(approvedEngine(process.execPath, otherArch), /architecture/);
  assert.notEqual(profileId(node, 1, { kind: "budget", maxTimeMs: 99 }), id);
  assert.notEqual(profileId({ ...node, binarySha256: "b".repeat(64) }, 1, infinite), id);
  assert.throws(() => installation({ ...node, threads: 5 }));
  assert.throws(() => profileId({ ...node, role: "deep" }, 2, infinite));
  assert.throws(() => searchLimit({ kind: "budget", maxTimeMs: 0 }));
  assert.throws(() => counter("18446744073709551616"));
  await assert.rejects(approvedEngine(process.execPath, node), /digest mismatch/);
});

test("Black mate, centipawns, WDL and bounds retain both perspectives, valid zero and 64-bit counters", () => {
  const row = parseInfo("info unknownfield 1 depth 11 score cp -30 lowerbound wdl 17 900 83 nodes 9007199254740993 time 44 pv e7e5 g1f3", black);
  assert.deepEqual(row.whiteScore, { unit: "cp", value: 30, bound: "upperbound" });
  assert.deepEqual(row.rawScore, { unit: "cp", value: -30, bound: "lowerbound" });
  assert.deepEqual(row.whiteWdl, [83, 900, 17]);
  assert.equal(row.nodes, "9007199254740993");
  assert.deepEqual(parseInfo("info depth 8 score mate 3 upperbound", black).whiteScore, { unit: "mate", value: -3, bound: "lowerbound" });
  assert.equal(parseInfo("info score mate 0", black).whiteScore?.value, 0);
  assert.deepEqual(parseInfo("info string depth 77 score cp 123", black), {});
  assert.throws(() => parseInfo("info score cp 40 pv e7e5 g1g5", black));
  assert.throws(() => parseInfo("info wdl 4 500 497", black));
});

test("only fresh complete ordered same-depth observations form sets; rank is not move identity", () => {
  const sets = new CandidateSets(2, true);
  const add = (rank: number, depth: number, move: string, bound = "") => sets.accept(parseInfo(
    `info multipv ${rank} depth ${depth} score cp 1 ${bound} pv ${move}`, white));
  assert.equal(add(1, 8, "e2e4"), undefined);
  assert.equal(add(2, 7, "d2d4"), undefined);
  add(1, 9, "e2e4");
  assert.equal(add(2, 9, "e2e4"), undefined);
  add(1, 9, "e2e4", "lowerbound");
  assert.equal(add(2, 9, "d2d4"), undefined);
  add(1, 9, "e2e4");
  add(1, 9, "d2d4");
  sets.accept({ nodes: "100" });
  const set = add(2, 9, "e2e4")!;
  assert.equal(set.iterationCompletion, "unknown");
  assert.deepEqual(set.rows.map(r => r.pv[0]), ["d2d4", "e2e4"]);
  const info = parseInfo("info multipv 1 depth 1 score cp 1 pv e2e4", white);
  assert.equal(new CandidateSets(1, false).accept(info), undefined);
  assert.equal(new CandidateSets(1, true).accept(info)?.rows.length, 1);
});

test("the pinned Linux transcript ends with a mixed-depth batch and does not promote it over the depth-nine set", () => {
  const lines = readFileSync("fixtures/analysis/stockfish-15.1-linux-multipv.uci", "utf8").trim().split("\n");
  const collector = new CandidateSets(2, true);
  const depths: number[] = [];
  let maxDepth = 0;
  for (const raw of lines.filter(line => line.startsWith("info "))) {
    const info = parseInfo(raw, black);
    maxDepth = Math.max(maxDepth, info.depth ?? 0);
    const set = collector.accept(info);
    if (set) depths.push(set.rows[0].depth);
  }
  assert.equal(maxDepth, 10);
  assert.deepEqual(depths, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(lines.at(-1), "bestmove e7e5 ponder g1f3");
});

class PipeChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough();
  commands: string[] = [];
  constructor() {
    super();
    this.stdin.on("data", data => {
      const cmd = data.toString().trim();
      this.commands.push(cmd);
      if (cmd === "quit") queueMicrotask(() => this.emit("close"));
    });
  }
  kill() { queueMicrotask(() => this.emit("close")); return true; }
  output(line: string) { this.stdout.write(line + "\n"); }
  handshake() {
    this.output("id name Stockfish test");
    for (const [name, max] of [["Threads", 32], ["Hash", 100000], ["MultiPV", 100], ["Skill Level", 20]]) {
      this.output(`option name ${name} type spin default 1 min 1 max ${max}`);
    }
    this.stdout.write("uc");
    this.output("iok");
  }
  get handle() { return this as unknown as ChildProcessWithoutNullStreams; }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function ready(child: PipeChild) { child.output("readyok"); await tick(); }
const search = (id: string, pos = white): Search => ({ binding: "round", jobId: id, position: pos, multiPv: 1, budget: infinite, remaining: infinite });

test("A→B→C drains old output and coalesces to C; same binding keeps the process and search", async () => {
  const child = new PipeChild(), events: EngineEvent[] = [];
  const actor = new NativeEngine(node, () => child.handle, e => events.push(e));
  try {
    actor.request(search("a"));
    child.handshake();
    await ready(child); await ready(child);
    assert.ok(child.commands.indexOf("setoption name Threads value 2") < child.commands.indexOf("setoption name Hash value 64"));
    const a = actor.status.segment!;
    actor.request(search("b", black)); actor.request(search("c", root("d2d4")));
    child.output("readyok"); child.stdout.write("info depth 24 score cp 3 ");
    child.output("pv e2e4");
    assert.equal(actor.status.phase, "stopping");
    assert.equal(events.find(e => e.kind === "line" && e.info?.depth === 24)?.kind, "line");
    child.output("bestmove e2e4"); child.output("info depth 55 score cp 2 pv e2e4");
    await ready(child);
    const c = actor.status.segment!;
    assert.equal(c.jobId, "c"); assert.notEqual(c.searchId, a.searchId);
    assert.equal(c.engineGeneration, a.engineGeneration);
    actor.request(search("c", root("d2d4")));
    assert.equal(actor.status.segment?.searchId, c.searchId);
    assert.equal(child.commands.filter(x => x.startsWith("go ")).length, 2);
    assert.equal(child.commands.filter(x => x === "ucinewgame").length, 1);
    assert.ok(!child.commands.some(x => x.endsWith("moves e2e4")));
    assert.ok(!events.some(e => e.kind === "line" && e.info?.depth === 55));
    actor.request("paused"); child.output("bestmove d7d5"); await ready(child);
    assert.equal(actor.status.phase, "idle");
    actor.request(search("c", root("d2d4"))); assert.notEqual(actor.status.segment?.searchId, c.searchId);
  } finally {
    const closing = actor.close(); child.output("bestmove d7d5"); await ready(child); await closing;
  }
});

test("stop timeout reaps the old child before cold restart and discards its generation", async () => {
  const children: PipeChild[] = [], spawned = new EventEmitter(), events: EngineEvent[] = [];
  const actor = new NativeEngine(node, () => {
    const child = new PipeChild(); children.push(child); spawned.emit("spawn"); return child.handle;
  }, e => events.push(e), { uci: 500, ready: 500, stop: 20, quit: 10, retry: 1 });
  actor.request(search("a"));
  const old = children[0];
  try {
    old.handshake(); await ready(old); await ready(old);
    const before = actor.status.segment;
    const cold = once(spawned, "spawn");
    actor.request(search("b", black));
    await cold;
    const next = children[1];
    next.handshake(); await ready(next); await ready(next);
    old.output("info depth 99 score cp 9 pv e2e4"); old.output("bestmove e2e4");
    assert.equal(actor.status.segment?.jobId, "b");
    assert.notEqual(actor.status.segment?.engineGeneration, before?.engineGeneration);
    assert.ok(events.some(e => e.kind === "end" && e.reason === "interrupted"));
    assert.ok(!events.some(e => e.kind === "line" && e.info?.depth === 99));
  } finally {
    const closing = actor.close(); children.at(-1)!.output("bestmove e7e5"); await ready(children.at(-1)!); await closing;
  }
});

test("finite budgets charge through stop once per segment and repeated MultiPV node counts once", () => {
  const q = new LocalQueue(node);
  const batch = demand("batch", white, { multiPv: 2, purpose: "batch", priority: "background", batchId: "grade",
    budget: { kind: "budget", maxTimeMs: 800, maxNodes: "1000" } });
  q.replace([batch], "running", 0);
  const a = asSearch(q.select(10)), first = segment(a, "1");
  q.observe({ kind: "start", segment: first }, 10);
  for (const rank of [1, 2]) q.observe({ kind: "line", raw: "", segment: first, info: { nodes: "606", rank } }, 100);
  q.replace([batch], "paused", 300);
  assert.equal(q.select(300), "paused");
  q.observe({ kind: "end", segment: first, reason: "stopped" }, 330);
  q.replace([], "idle", 400);
  q.replace([batch], "running", 550);
  const b = asSearch(q.select(550));
  assert.deepEqual(b.remaining, { kind: "budget", maxTimeMs: 480, maxNodes: "394" });
  const second = segment(b, "2");
  q.observe({ kind: "start", segment: second }, 550);
  assert.equal(q.select(1030), "paused");
  q.observe({ kind: "end", segment: second, reason: "stopped" }, 1034);
  assert.equal(q.read("batch", 1100)?.state, "incomplete");
  assert.equal(q.read("batch", 1100)?.spentMs, 804);
  assert.equal(q.select(1100), "paused");
});

test("dispatch is fair under stable demand, ages background work and preempts an unproductive urgent search", () => {
  const q = new LocalQueue(node);
  const demands = [demand("a"), demand("b", black, { purpose: "replay", priority: "upcoming" }), demand("c", root("d2d4"),
    { purpose: "batch", priority: "background", budget: { kind: "budget", maxTimeMs: 60000 }, batchId: "one" })];
  q.replace(demands, "running", 0);
  let chosen = asSearch(q.select(0)), current = segment(chosen, "0");
  q.observe({ kind: "start", segment: current }, 0);
  const served = new Set([chosen.jobId]);
  for (let now = 100; now <= 40000; now += 100) {
    const next = asSearch(q.select(now));
    if (next.jobId === chosen.jobId) continue;
    q.observe({ kind: "end", segment: current, reason: "stopped" }, now);
    chosen = asSearch(q.select(now)); current = segment(chosen, String(now));
    q.observe({ kind: "start", segment: current }, now);
    served.add(chosen.jobId);
    if (served.size === 3) break;
  }
  assert.equal(served.size, 3);
});

test("cached scores survive switches, are scoped to their own positions, and segment depth starts over", () => {
  const q = new LocalQueue(node);
  const a = demand("a"), b = demand("b", black);
  q.replace([a, { ...a, id: "a-again" }], "running", 0);
  const first = segment(asSearch(q.select(0)), "one");
  q.observe({ kind: "start", segment: first }, 0);
  q.observe({ kind: "line", raw: "", segment: first, info: parseInfo("info depth 24 score cp 20 pv e2e4", white) }, 200);
  q.replace([a, b], "running", 400);
  assert.equal(q.read("a-again", 400), undefined); assert.equal(q.read("b", 400)?.sample, undefined);
  assert.notEqual(asSearch(q.select(400)).jobId, first.jobId);
  q.observe({ kind: "end", segment: first, reason: "stopped" }, 420);
  const other = segment(asSearch(q.select(420)), "two");
  q.observe({ kind: "start", segment: other }, 420);
  assert.ok(q.read("a", 430)?.cached);
  q.replace([a], "running", 500);
  assert.equal(q.read("b", 500), undefined);
  q.observe({ kind: "end", segment: other, reason: "stopped" }, 501);
  const revisit = segment(asSearch(q.select(501)), "three");
  q.observe({ kind: "start", segment: revisit }, 501);
  q.observe({ kind: "line", raw: "", segment: revisit, info: parseInfo("info depth 3 score cp 2 pv g1f3", white) }, 510);
  const view = q.read("a", 510)!;
  assert.equal(view.sample?.row.depth, 24); assert.equal(view.currentDepth, 3); assert.ok(view.cached);
  assert.equal(asSearch(q.select(501 + schedulingV1.maxSliceMs)).jobId, revisit.jobId);
});

test("LocalSlot drives one process; two subscriptions, priority edits and immediate reads leave go unchanged", async () => {
  let launches = 0, now = 0;
  const child = new PipeChild(), slot = new LocalSlot(node, () => { launches++; return child.handle; }, () => {}, () => now);
  const a = demand("a"), same = { ...a, id: "dup" };
  try {
    slot.replace([a, same], "running"); child.handshake(); await ready(child); await ready(child);
    const id = slot.read("a")?.currentSearchId;
    now = 12000;
    slot.replace([{ ...same, purpose: "replay", priority: "upcoming" }], "running");
    for (let i = 0; i < 100; i++) assert.equal(slot.read("dup")?.currentSearchId, id);
    slot.replace([same, demand("b", black)], "running");
    child.output("bestmove g1f3"); await ready(child);
    assert.equal(launches, 1); assert.equal(child.commands.filter(x => x.startsWith("go ")).length, 2);
  } finally {
    const closing = slot.close(); child.output("bestmove e7e5"); await ready(child); await closing;
  }
});

test("legacy cutover barrier closes admission synchronously and waits for every owned WASM child", async () => {
  const { LegacyStockfish } = await import("../src/server/legacy-stockfish.js");
  const pool = new LegacyStockfish();
  const first = pool.launch()!, second = pool.launch()!;
  first.kill();
  assert.equal(pool.count, 2);
  const draining = pool.drain();
  assert.equal(pool.launch(), undefined);
  await draining;
  assert.equal(pool.count, 0);
  assert.ok(second.exitCode !== null || second.signalCode !== null);
  assert.equal(pool.launch(), undefined);
  await pool.drain();
});

test("live alternatives share a job with a scalar subscriber and never supply a child or a fixed-budget grade", () => {
  const q = new LocalQueue(node);
  const alternatives = demand("lines", white, { purpose: "live-alternatives", priority: "live-alternatives", multiPv: 2 });
  const scalar = demand("board", white, { purpose: "live-evaluation" });
  const replay = demand("archived-child", black, { purpose: "replay", priority: "upcoming" });
  const grade = demand("grade", white, { purpose: "batch", priority: "background", batchId: "grade-run",
    budget: { kind: "budget", maxTimeMs: 500, maxNodes: "300" } });
  q.replace([alternatives, scalar, replay, grade], "running", 0);
  const s = asSearch(q.select(0)), active = segment(s, "1");
  assert.equal(s.multiPv, 2);
  assert.equal(q.read("board", 0)?.jobId, q.read("lines", 0)?.jobId);
  assert.notEqual(q.read("grade", 0)?.jobId, s.jobId);
  q.observe({ kind: "start", segment: active }, 0);
  q.observe({ kind: "line", raw: "", segment: active, info: parseInfo("info depth 18 multipv 1 score cp 9 pv e2e4", white) }, 10);
  assert.equal(q.read("lines", 10)?.sample, undefined);
  assert.equal(q.read("board", 10)?.sample?.row.depth, 18);
  assert.equal(q.read("archived-child", 10)?.sample, undefined);
  assert.equal(q.read("grade", 10)?.sample, undefined);
  q.replace([alternatives, replay, grade], "paused", 11);
  assert.equal(q.select(11), "paused");
  assert.equal(q.read("board", 11), undefined);
  assert.equal(q.read("lines", 11)?.jobId, s.jobId);
});

test("disconnected local grace never admits a new scene and respects active expiry and its finite cap", async () => {
  const {DurableLocalSlot} = await import("../src/analysis/durable-slot.js");
  type Journal = import("../src/analysis/journal.js").WorkerJournal;
  type Control = import("../src/analysis/control.js").ControlStatus;
  let now = 0;
  const control: Control = {lease:{leaseId:"l",fence:"1",journalId:"j",coordinatorId:"p",incarnationId:"i",expiresAt: 50},
    confirmed:true,revision:"1",fence:"1",ack:"0",graceEndsAt:200};
  const child = new PipeChild();
  const slot = new DurableLocalSlot(node, () => child.handle, {status:{recording:"ready"},dispatch:async()=>{},record:()=>{}} as unknown as Journal, () => control, () => now);
  const a = demand("a",white,{expiresAt:150});
  try {
    slot.replace([a, demand("b", black, {priority:"upcoming"})], "running", "1", {});
    await tick(); child.handshake(); await ready(child); await ready(child);
    const running = slot.actor.status.segment!;
    assert.ok(running);
    now=60; slot.tick(); assert.equal(slot.status.leasePhase,"grace");
    assert.equal(slot.actor.status.segment?.searchId,running.searchId);
    // New coordinator acquires during grace and confirms the same current work.
    control.fence="2"; control.confirmed=false;
    control.lease={...control.lease!,leaseId:"two",fence:"2",expiresAt:100};
    slot.tick(); assert.equal(slot.actor.status.segment?.searchId,running.searchId);
    control.confirmed=true; control.revision="2";
    slot.replace([a,demand("b",black,{priority:"upcoming"})], "running", "2", {});
    assert.equal(slot.status.dispatch?.fence,"1");
    now=151; slot.tick(); assert.equal(slot.actor.status.phase,"stopping");
    child.output("bestmove e2e4"); await ready(child); await tick();
    assert.equal(slot.status.demands[0].view, undefined);
    assert.equal(child.commands.filter(s=>s.startsWith("go ")).length,1);
    now=250; slot.tick(); assert.equal(slot.status.leasePhase,"paused");
    assert.equal(slot.actor.status.segment,undefined);
  } finally { await slot.close(); }
});
