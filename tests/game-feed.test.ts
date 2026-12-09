import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { loadCatalogue } from "../src/server/catalogue.js";
import { GameFeed } from "../src/server/game-feed.js";
import { Store } from "../src/server/store.js";

const game = loadCatalogue().games[3];
const chapter = "https://lichess.org/broadcast/test/round/wIwJtPqz/IriXvwPw";
function pgn(moves: string, result: string) {
  return `[Event "${game.binding!.events[0]}"]
[Round "4.1"]
[White "White"]
[Black "Black"]
[WhiteFideId "${game.white.id}"]
[BlackFideId "${game.black.id}"]
[GameURL "${chapter}"]
[Result "${result}"]

${moves} ${result}`;
}

test("cold final needs full delay, a validated released archive can rejoin, and an amendment buffers again", async () => {
  const store = new Store(":memory:");
  let now = 1000, result = "1-0";
  const select = (epoch: number, delayMs = 60_000) => new GameFeed(store, epoch, "mapped-game", game, {
    wallNow: () => now, delayMs, request: async () => new Response(pgn("", result)),
  });
  let feed = select(1);
  const position = () => feed.released.position;
  try {
    await setImmediate(); feed.tick();
    assert.equal(position(), undefined);
    now += 59_999; feed.tick();
    assert.equal(position(), undefined);
    now++; feed.tick();
    assert.equal(feed.released.position?.summary.result, "1-0");
    feed.stop();
    feed = select(1, 0);
    assert.equal(feed.delay, 60_000);
    feed.stop();
    feed = select(2);
    await setImmediate(); feed.tick();
    assert.equal(feed.released.position?.summary.result, "1-0");
    feed.stop();
    result = "0-1"; feed = select(3);
    await setImmediate(); feed.tick();
    assert.equal(position(), undefined);
    now += 60_000; feed.tick();
    assert.equal(feed.released.position?.summary.result, "0-1");
  } finally { feed.stop(); store.close(); }
});

test("Leela follows the bound chapter, colours, ply and FEN and discards the old socket on a correction", async () => {
  const store = new Store(":memory:");
  class Socket extends EventTarget {
    sent?: object;
    send(body: string) { this.sent = JSON.parse(body); }
    close() {}
    frame(body: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(body) })); }
  }
  const sockets: Socket[] = [];
  let now = 1, moves = "1. e4";
  const feed = new GameFeed(store, 1, "game", game, {
    wallNow: () => now, request: async () => new Response(pgn(moves, "*")), openSocket() {
      const socket = new Socket(); sockets.push(socket); return socket;
    },
  });
  try {
    await setImmediate(); feed.tick();
    const first = sockets[0], gameId = 9;
    const offer = { gameId, feedUrl: chapter, player1: { fideId: game.white.id }, player2: { fideId: game.black.id } };
    first.frame({ games: [{ ...offer, player1: offer.player2 }] });
    assert.equal(first.sent, undefined);
    first.frame({ games: [offer] });
    assert.deepEqual(first.sent, { gameId, ply: 1 });
    const frame = (fen: string) => ({
      positions: [{ gameId, ply: 1, fen }],
      evaluations: [{ gameId, ply: 1, evalId: 1, variations: [{ pvUci: "c7c5 g1f3" }] }],
    });
    first.frame(frame(game.startFen)); feed.tick();
    assert.deepEqual(feed.released.analysis, {});
    const old = frame(feed.released.position!.actual.fen);
    first.frame(old); feed.tick();
    assert.deepEqual(feed.released.analysis?.leela, { line: ["c5", "Nf3"], historyVerified: true });
    moves = "1. d4"; now += 15_000; feed.tick(); await setImmediate(); feed.tick();
    assert.equal(sockets.length, 2);
    first.frame(old); feed.tick();
    assert.deepEqual(feed.released.analysis, {});
    assert.equal(feed.released.position?.revision, 2);
    assert.deepEqual(feed.released.position?.moves, ["d4"]);
  } finally { feed.stop(); store.close(); }
});

test("a migrated G1 summary stays timestamped until a full PGN is available, and stays hidden during delay refill", async () => {
  const { Broadcast } = await import("../src/server/broadcast.js");
  for (const delayMs of [0, 60_000]) {
    const store = new Store(":memory:");
    const catalogue = loadCatalogue();
    store.selectGame("take", 0, "real", game.id);
    const summary = { result: "1-0", fen: game.startFen, plies: 0, lastSan: null, observedAt: "2026-11-28T12:00:00Z" };
    const identity = JSON.stringify([catalogue.eventId, game.id, game.white.id, game.black.id, game.startFen, game.binding]);
    store.saveSummary(1, game.id, { summary, identity });
    const broadcast = new Broadcast(store, { delayMs, wallNow: () => 1, request: async () => new Response("", { status: 503 }) }, () => {});
    try {
      const snapshot = broadcast.current;
      assert.equal(snapshot.mode, "REAL");
      assert.equal(snapshot.state, delayMs ? "buffering" : "finished");
      assert.deepEqual(snapshot.summary, delayMs ? null : summary);
      assert.equal(snapshot.position, undefined);
    } finally { broadcast.stop(); store.close(); }
  }
});

test("late-join score history respects delay, survives restart and drops the corrected suffix", async () => {
  const { Chess } = await import("chess.js");
  const store = new Store(":memory:");
  const board = new Chess();
  const play = ["e4", "e5", "Nf3"];
  const positions = [board.fen(), ...play.map(move => board.move(move).after)];
  let now = 100, moves = "1. e4 e5 2. Nf3", online = true;
  let socket!: Socket;
  class Socket extends EventTarget {
    send() {}
    close() {}
    sendFrame(data: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
  }
  const start = () => new GameFeed(store, 1, "late-take", game, {
    wallNow: () => now, delayMs: 2000, pollMs: 15_000,
    request: async url => {
      if (new URL(String(url)).hostname !== "analysis.sesse.net") return new Response(pgn(moves, "*"));
      if (!online) return new Response(null, { status: 503 });
      return Response.json({ position: { history: play, fen: positions[3],
        player_w: game.binding!.sessePlayers!.white, player_b: game.binding!.sessePlayers!.black },
        score_history: { 0: ["cp", 12], 1: ["cp", 0], 2: ["cp", -17] }, pv: ["Nc6"], score: ["cp", 23] },
      { headers: { "x-rglm": "1" } });
    },
    openSocket: () => socket = new Socket(),
  });
  let feed = start();
  const pawns = () => feed.facts?.samples.map(point => point.pawns);
  try {
    await setImmediate();
    now = 1100;
    socket.sendFrame({ games: [{ gameId: 7, feedUrl: chapter,
      player1: { fideId: game.white.id }, player2: { fideId: game.black.id } }] });
    const frame = { positions: positions.map((fen, ply) => ({ fen, ply, gameId: 7,
      scoreW: 100 + 10 * ply, scoreD: 750, scoreB: 150 - 10 * ply })) };
    socket.sendFrame(frame);
    feed.tick();
    assert.equal(feed.facts, undefined);
    now = 2100; feed.tick();
    assert.deepEqual(pawns(), [.12, 0, -.17, .23]);
    assert.equal(feed.released.analysis?.sesse?.pawns, .23);
    assert.equal(feed.facts!.samples.some(point => point.wdl), false);
    now = 3100; feed.tick();
    assert.deepEqual(feed.facts!.samples[1].wdl, [11, 75, 14]);
    assert.deepEqual(feed.released.analysis?.leela?.wdl, [13, 75, 12]);
    const authority = store.authorityAt(1, "late-take", now)!;
    assert.equal(store.historyAfter(authority.id, 0, now).length, 2);
    socket.sendFrame(frame);
    assert.equal(store.historyAfter(authority.id, 0, Infinity).length, 2);
    feed.stop(); online = false; feed = start();
    await setImmediate();
    assert.deepEqual(pawns(), [.12, 0, -.17, .23]);
    assert.deepEqual(feed.facts!.samples[0].wdl, [10, 75, 15]);
    moves = "1. e4 c5"; now += 15_000; feed.tick(); await setImmediate();
    now += 2000; feed.tick();
    assert.deepEqual(pawns(), [.12, 0, undefined]);
    assert.deepEqual(feed.facts!.samples.map(point => point.wdl), [[10,75,15], [11,75,14], undefined]);
  } finally { feed.stop(); store.close(); }
});

test("shadow receives freshly validated raw roots during delay, keeps identical polls silent and pauses on interruption", async()=>{
  const store=new Store(":memory:");
  let now=100, moves="1. e4", online=true;
  const targets: import("../src/analysis/director/shadow.js").RawTarget[]=[];
  const start=()=>new GameFeed(store,7,"bound",game,{wallNow:()=>now,delayMs:60000,pollMs:15000,
    request:async()=>online?new Response(pgn(moves,"*")):new Response(null,{status:503}),
    openSocket:()=>Object.assign(new EventTarget(),{send(){},close(){}}),onValidatedRoot:t=>targets.push(t)});
  let feed=start();
  try {
    await setImmediate(); feed.tick(); const first=targets[0];
    assert.ok(typeof first==="object"); assert.equal(first.epoch,7); assert.deepEqual(first.moves,["e4"]);
    assert.equal(feed.released.position,undefined); assert.equal(first.eligible,60100);
    now+=15000;feed.tick();await setImmediate();assert.equal(targets.length,1);
    moves="1. d4";now+=15000;feed.tick();await setImmediate();
    const next=targets.at(-1);assert.ok(typeof next==="object");assert.equal(next.revision,2);
    feed.stop();targets.length=0;online=false;feed=start();
    assert.equal(targets.length,0);await setImmediate();assert.deepEqual(targets,["paused"]);
    online=true;now+=30000;feed.tick();await setImmediate();
    assert.ok(typeof targets.at(-1)==="object"); assert.equal(feed.released.position?.moves[0],"e4");
  }finally{feed.stop();store.close();}
});

test("shared programme admits raw alternatives before delay, binds scene work to release and cancels a corrected suffix", async()=>{
  const {Broadcast}=await import("../src/server/broadcast.js");
  const {demandRows}=await import("../src/analysis/director/local-needs.js");
  const store=new Store(":memory:");
  store.beginLocalTransfer(0,"native","worker","journal");store.finishLocalTransfer(1,"native");
  let now=1000,moves="1. e4";
  let needs:import("../src/analysis/director/local-needs.js").LocalNeeds={live:"idle"};
  const broadcast=new Broadcast(store,{autoSelectGame:false,pollMs:1000,delayMs:60000,wallNow:()=>now,
    localRunner:{set:n=>{needs=n;}},request:async url=>String(url).includes(game.binding!.roundId+".pgn")?
      new Response(pgn(moves,"*")):new Response(null,{status:404}),
    openSocket:()=>Object.assign(new EventTarget(),{send(){},close(){}})},()=>{});
  const tick=async()=>{broadcast.tick();await setImmediate();broadcast.tick();};
  const scene=()=>needs.scene;
  const current=()=>broadcast.current;
  try{
    broadcast.select("take","select-game",0,game.id);await tick();
    assert.equal(demandRows(needs)[0].purpose,"live-alternatives");assert.equal(scene(),undefined);
    const initial=current();assert.ok(initial.mode==="REAL" && !initial.position);
    now+=60000;await tick();assert.deepEqual(scene()?.root.moves,["e4"]);
    moves="1. d4";now+=2000;await tick();
    assert.deepEqual(demandRows(needs)[0].position.movesUci,["d2d4"]);
    assert.equal(scene(),undefined);
    assert.ok(broadcast.current.mode==="REAL" && broadcast.current.position?.moves[0]==="e4");
    broadcast.select("clear","clear-selection",1);await tick();
    assert.deepEqual(demandRows(needs),[]);
  }finally{broadcast.stop();store.close();}
});

for (const publishLocalAuxiliary of [false, true]) test(
  `released replay score respects the installation gate (enabled=${publishLocalAuxiliary}) and clears promptly`,async()=>{
  const {Broadcast}=await import("../src/server/broadcast.js");
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {scalarTargets,sceneProjectionId}=await import("../src/analysis/director/scene-projection.js");
  const store=new Store(":memory:"), shadow=new class extends ShadowAnalysis {override enable(){} }("unused");
  const transfer=store.beginLocalTransfer(0,"native","worker","journal");
  store.bindLocalBoot(transfer.revision,"boot");store.finishLocalTransfer(transfer.revision,"native");store.saveShadowEnabled(true);
  let now=1000, needs:import("../src/analysis/director/local-needs.js").LocalNeeds={live:"idle"};
  let permits:import("../src/analysis/director/scene-projection.js").SceneReadPermit[]=[];
  const broadcast=new Broadcast(store,{shadow,publishLocalAuxiliary,autoSelectGame:false,delayMs:1000,wallNow:()=>now,
    localRunner:{set:n=>{needs=n;shadow.setNeeds(n);},readPermits:()=>permits},
    request:async url=>String(url).includes(game.binding!.roundId+".pgn")?new Response(pgn("1. e4 e5","1-0")):new Response(null,{status:404}),
    openSocket:()=>Object.assign(new EventTarget(),{send(){},close(){}})},()=>{});
  const tick=async()=>{broadcast.tick();await setImmediate();broadcast.tick();};
  try{
    broadcast.select("take","select-game",0,game.id);await tick();now+=1000;await tick();
    const [t]=scalarTargets(needs);assert.equal(t?.d.purpose,"replay");
    const item={id:"",kind:"local-scene-score" as const,worker:"worker",journal:"journal",boot:"boot",seq:"1",profile:"p",
      dispatch:"d",job:"job",fence:"1",revision:"4",originRevision:"2",originDemands:["first"],demand:t.d.id,purpose:"replay",
      scene:t.d.sceneId!,scope:t.scope,archive:false,frame:t.frame,binding:t.binding,witness:t.witness,generation:"g",search:"cached-replay",
      firstReceipt:now-999,eligibleAt:now+1,row:{depth:14,rank:1,pv:["e2e4"],whiteScore:{unit:"cp",bound:"exact",value:12} as const}};
    item.id=sceneProjectionId(item);
    permits=[{ownerRevision:store.localExecution().revision,worker:"worker",journal:"journal",boot:"boot",fence:"1",
      revision:"4",sinceRevision:"4",profiles:["p"],demand:t.d.id,purpose:"replay",scope:t.scope,positionKey:t.binding.positionKey,
      epoch:1,root:t.binding.authorityRootId,identity:needs.replay!.root.identity,delay:1000,archive:false}];
    assert.equal(shadow.receiveProjection!(item),undefined);assert.equal(broadcast.shadowReport().releasedLocalScores,undefined);
    now++;await tick();assert.equal(shadow.receiveProjection!(item),"accepted");
    assert.equal(broadcast.shadowReport().releasedLocalScores?.[0].search,"cached-replay");
    assert.ok(!JSON.stringify(broadcast.current).includes("cached-replay"));
    const current = () => {
      const snapshot = broadcast.current;
      assert.ok(snapshot.mode === "REAL");
      assert.equal(broadcast.operator().programme, snapshot);
      return snapshot;
    };
    assert.equal(current().recap?.nativeBoardScore, undefined);
    shadow.projectionReady = true;
    await tick();
    assert.deepEqual(current().recap?.nativeBoardScore, publishLocalAuxiliary ?
      { depth: 14, source: { provider: "local-queue", profile: "p" }, pawns: 0.12, score: "+0.12" } : undefined);
    assert.equal(current().recap?.boardScore, undefined);
    const stable = current();
    await tick();
    assert.equal(current(), stable);
    assert.equal(needs.replay?.ply, item.frame); // Publication leaves the demand admitted.
    const valid = permits;
    permits = [{ ...valid[0], fence: "2" }];
    await tick();
    assert.equal(current().recap?.nativeBoardScore, undefined);
    permits = valid;
    await tick();
    assert.equal(!!current().recap?.nativeBoardScore, publishLocalAuxiliary);
    broadcast.control("hold", 1, "hold", undefined);
    assert.equal(current().state, "hold");
    assert.equal(current().recap?.nativeBoardScore, undefined);
    broadcast.control("resume", 1, "resume", undefined);
    await tick();
    assert.equal(!!current().recap?.nativeBoardScore, publishLocalAuxiliary);
    assert.equal(current().recap?.samples[item.frame!].pawns, undefined);
    store.feedEvent(1, needs.replay!.root.identity, "history", item.binding.authorityRootId,
      now, now + 1000, null, [{ply: item.frame!, pawns: 0.44}]);
    now += 1000;
    await tick();
    assert.equal(current().recap?.boardScore, "+0.44");
    assert.equal(current().recap?.nativeBoardScore, undefined);
    assert.equal(needs.replay, undefined);
    broadcast.setShadow("disable", 1, false, store.shadowRevision());
    await tick();
    assert.equal(current().recap?.nativeBoardScore, undefined);
    broadcast.select("drop","clear-selection",1);await tick();
    assert.equal(broadcast.shadowReport().releasedLocalScores,undefined);
  }finally{broadcast.stop();store.close();}
});

test("coherent alternatives are diagnostic only across delay, HOLD, corrections and owner reversal",async()=>{
  const {Broadcast}=await import("../src/server/broadcast.js");
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {readPermits}=await import("../src/analysis/director/read-permits.js");
  const {demandRows}=await import("../src/analysis/director/local-needs.js");
  const {validatedTarget}=await import("../src/analysis/director/shadow.js");
  const {alternativesId}=await import("../src/analysis/director/projection.js");
  const {digest}=await import("../src/analysis/contracts.js");
  const store=new Store(":memory:"),shadow=new class extends ShadowAnalysis {override enable(){} }("unused");
  const transfer=store.beginLocalTransfer(0,"native","worker","journal");
  store.bindLocalBoot(transfer.revision,"boot");store.finishLocalTransfer(transfer.revision,"native");store.saveShadowEnabled(true);
  let now=1000,moves="1. e4",needs:import("../src/analysis/director/local-needs.js").LocalNeeds={live:"idle"};
  let permits:import("../src/analysis/director/projection.js").AlternativesReadPermit[]=[];
  const broadcast=new Broadcast(store,{shadow,autoSelectGame:false,delayMs:1000,wallNow:()=>now,
    localRunner:{set:n=>{needs=n;shadow.setNeeds(n);},alternativesPermits:()=>permits},
    request:async url=>String(url).includes(game.binding!.roundId+".pgn")?new Response(pgn(moves,"*")):new Response(null,{status:404}),
    openSocket:()=>Object.assign(new EventTarget(),{send(){},close(){}})},()=>{});
  const tick=async()=>{broadcast.tick();await setImmediate();broadcast.tick();};
  try{
    broadcast.select("take","select-game",0,game.id);await tick();
    assert.ok(typeof needs.live!=="string");const raw=needs.live,target=validatedTarget(raw);assert.ok(typeof target!=="string");
    permits=readPermits(demandRows(needs),needs,{ownerRevision:store.localExecution().revision,worker:"worker",journal:"journal",boot:"boot",
      fence:"1",revision:"4",profiles:["scalar","multi"]},new Map()).alternatives;
    const rows=[{depth:18,rank:1,pv:["e7e5"],whiteScore:{unit:"cp",bound:"exact",value:12} as const},
      {depth:18,rank:2,pv:["c7c5"],whiteScore:{unit:"cp",bound:"exact",value:20} as const}];
    const item={kind:"local-live-alternatives" as const,id:"",worker:"worker",journal:"journal",boot:"boot",seq:"1",profile:"multi",
      dispatch:"d",job:"job",fence:"1",revision:"4",originRevision:"4",originDemands:[permits[0].demand],demand:permits[0].demand,
      binding:target.binding,witness:digest([raw.startFen,raw.moves,raw.fen]),generation:"g",search:"cached-alternatives",
      firstReceipt:1001,eligibleAt:2001,row:rows[0],set:{iterationCompletion:"unknown" as const,rows}};
    item.id=alternativesId(item);
    assert.equal(shadow.receiveProjection!(item),undefined);assert.equal(broadcast.shadowReport().releasedAlternatives,undefined);
    now=2001;await tick();assert.equal(shadow.receiveProjection!(item),"accepted");
    assert.deepEqual(broadcast.shadowReport().releasedAlternatives?.rows,rows);
    for(let i=0;i<20;i++)broadcast.shadowReport(); // reads admit no work
    assert.ok(!JSON.stringify(broadcast.current).includes("cached-alternatives"));
    assert.ok(!JSON.stringify(broadcast.operator().programme).includes("cached-alternatives"));
    broadcast.control("hold",1,"hold",undefined);assert.equal(broadcast.shadowReport().releasedAlternatives,undefined);
    broadcast.control("resume",1,"resume",undefined);await tick();assert.equal(broadcast.shadowReport().releasedAlternatives?.search,item.search);
    permits=[];assert.equal(broadcast.shadowReport().releasedAlternatives,undefined);
    permits=readPermits(demandRows(needs),needs,{ownerRevision:store.localExecution().revision,worker:"worker",journal:"journal",boot:"boot",
      fence:"1",revision:"4",profiles:["scalar","multi"]},new Map()).alternatives;
    store.beginLocalTransfer(store.localExecution().revision,"legacy","worker","journal");
    assert.equal(broadcast.shadowReport().releasedAlternatives,undefined);
    moves="1. d4";now=4000;await tick();now=5000;await tick();
    assert.equal(broadcast.shadowReport().releasedAlternatives,undefined);
  }finally{broadcast.stop();store.close();}
});
