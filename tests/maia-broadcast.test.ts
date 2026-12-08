import { Broadcast } from "../src/server/broadcast.js";
import { Store } from "../src/server/store.js";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Chess } from "chess.js";
import { MaiaFeed } from "../src/server/providers/maia.js";
import { cloudStockfish, localStockfish, stockfishFailover } from "../src/server/providers/stockfish-backup.js";
import { loadCatalogue } from "../src/server/catalogue.js";
import { decodeBoundGame } from "../src/server/game-summary.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

const game = loadCatalogue().games[0];
const pgn = `[Event "FIDE World Chess Championship Match"]
[Round "1.1"]
[White "Sindarov"]
[Black "Gukesh D"]
[WhiteFideId "${game.white.id}"]
[BlackFideId "${game.black.id}"]
[GameURL "https://lichess.org/broadcast/test/round/${game.binding!.roundId}/${game.binding!.chapterId}"]
[Result "*"]

1. e4 *`;
const root = decodeBoundGame(game, pgn);

test("Maia uses the delayed, verified mainline, revises the same root and discards a takeback", async () => {
  const fens = [game.startFen, root.fen];
  const chapter = game.binding!.chapterId;
  const rows = [{ ply: 0, fen: fens[0], moves: [] }, {
    ply: 1, fen: fens[1], moves: [{ uci: "e7e5", p_elite: .3, p_elite_pk: .6 }, { uci: "c7c5", p_elite: .7, p_elite_pk: .4 }],
    pk_ready: true, human_bar: [.2,.6,.2], blunder_risk: 0,
    played: { san: "e4", was_top: true, sf_best_played: false, p_elite: .12 },
  }];
  let now = 0;
  let reply: Record<string, unknown> = { game_id: chapter, plies: rows, last_ply: 1, cursor: "1" };
  const urls: string[] = [];
  const feed = new MaiaFeed(chapter, async url => { urls.push(String(url)); return Response.json(reply); }, () => now);
  try {
    assert.deepEqual(feed.at(fens, false, now, 500), {});
    await setImmediate();
    assert.deepEqual(feed.at(fens, false, 499, 500), {});
    const current = feed.at(fens, false, 500, 500).prediction!;
    assert.deepEqual(current.moves[0], { uci: "e7e5", san: "e5", probability: .6 });
    assert.equal(current.blunderRisk, 0);
    assert.deepEqual(feed.at([game.startFen, new Chess().move("d4").after], false, 500, 500), {});
    assert.deepEqual(feed.at(fens, true, 500, 500).recap?.white, { moves: 1, maia: 1, stockfish: 0 });
    reply = { game_id: chapter, plies: [{ ...rows[1], pk_ready: false }], last_ply: 1, cursor: "2" };
    now = 5000; feed.at(fens, false, now, 500); await setImmediate();
    assert.match(urls[1], /since=1/);
    assert.equal(feed.at(fens, false, 5499, 500).prediction!.moves[0].san, "e5");
    assert.equal(feed.at(fens, false, 5500, 500).prediction!.moves[0].san, "c5");
    reply = { game_id: chapter, plies: [], last_ply: 0, cursor: "3" };
    now = 10000; feed.at(fens, false, now, 500); await setImmediate();
    assert.deepEqual(feed.at(fens, false, 10500, 500), {});
  } finally { feed.stop(); }
});

test("cloud PVs keep the White perspective, validate the root and decode Lichess castling", async () => {
  const payload = { fen: root.fen, depth: 58, pvs: [{ cp: 22, moves: "e7e5 g1f3 b8c6 f1b5 g8f6 e1h1" }] };
  const read = async () => Response.json(payload);
  const signal = new AbortController().signal;
  const cloud = await cloudStockfish(root.fen, read, signal);
  assert.deepEqual(cloud?.line, ["e5", "Nf3", "Nc6", "Bb5", "Nf6", "O-O"]);
  assert.equal(cloud?.pawns, .22);
  assert.equal(cloud?.stockfishSource, "Lichess cloud");
  assert.equal(await cloudStockfish(game.startFen, read, signal), undefined);
  payload.pvs[0].moves = "e7e4";
  assert.equal(await cloudStockfish(root.fen, read, signal), undefined);
});

test("Sesse returns immediately, a late cloud reply stays in reserve and the next outage uses it", async () => {
  const controller = new AbortController();
  const requested = deferred<void>();
  const response = deferred<Response>();
  const reads: (string | undefined)[] = [];
  const primary = stockfishFailover(root, controller.signal, () => { requested.resolve(); return response.promise; },
    a => reads.push(a?.stockfishSource ?? (a ? "Sesse" : undefined)));
  try {
    await requested.promise;
    primary({ line: ["e5"] }, {});
    response.resolve(Response.json({ fen: root.fen, depth: 55, pvs: [{ moves: "c7c5", cp: -16 }] }));
    await setImmediate();
    assert.deepEqual(reads, ["Sesse"]);
    primary(null, "outage");
    primary({ line: ["d5"] }, {});
    assert.deepEqual(reads, ["Sesse", "Lichess cloud", "Sesse"]);
  } finally { controller.abort(); }
});

test("an uncached root gets a legal PV and score from the bundled local engine", { timeout: 15000 }, async () => {
  const controller = new AbortController();
  const read = deferred<string>();
  const primary = stockfishFailover(root, controller.signal, async () => new Response(null, { status: 404 }), a => {
    if (a?.stockfishSource) {
      const board = new Chess(root.fen);
      for (const move of a.line) board.move(move);
      assert.ok(a.line.length && a.whiteScore);
      read.resolve(a.stockfishSource);
    }
  }, () => ({ depth: 8, seconds: 1 }));
  try {
    assert.equal(await read.promise, "Local Stockfish");
    primary({ line: ["e5"] }, {});
  } finally { controller.abort(); }
  assert.equal(await localStockfish(root, controller.signal), undefined);
});

test("the live rotation and finished match recap use the same selected Maia chapter", async () => {
  const store = new Store(":memory:");
  const chapter = game.binding!.chapterId;
  let gamePgn = pgn, now = Date.parse(game.scheduledStart!);
  const app = new Broadcast(store, { autoSelectGame: false, pollMs: 10, wallNow: () => now,
    request: async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith(game.binding!.roundId + ".pgn")) return new Response(gamePgn);
      if (path.endsWith("/live/" + chapter)) return Response.json({ game_id: chapter, cursor: "1", last_ply: 1,
        plies: [{ fen: game.startFen, ply: 0, moves: [] }, { fen: root.fen, ply: 1,
          moves: [{ uci: "c7c5", p_elite: .71 }], played: { san: "e4", was_top: true, sf_best_played: true, p_elite: .8 } }] });
      return new Response(null, { status: 404 });
    }, openSocket: () => Object.assign(new EventTarget(), { send() {}, close() {} }),
  }, () => {});
  try {
    app.select("maia", "select-game", 0, game.id);
    async function tick() { await setImmediate(); app.tick(); await setImmediate(); app.tick(); }
    await tick();
    now += 8000;
    await tick();
    const live = app.current;
    assert.ok(live.mode === "REAL" && live.live);
    assert.equal(live.live.maia?.moves[0].san, "c5");
    assert.equal(live.live.panel, "maia");
    gamePgn = pgn.replace('[Result "*"]', '[Result "1-0"]').replace('e4 *', 'e4 1-0');
    now += 12_000;
    await tick();
    await tick();
    const finished = app.current;
    assert.ok(finished.mode === "REAL" && finished.recap);
    assert.deepEqual(finished.matchRecap?.latest?.maia?.white, { maia: 1, stockfish: 1, moves: 1 });
    assert.equal(finished.live, undefined);
  } finally { app.stop(); store.close(); }
});
