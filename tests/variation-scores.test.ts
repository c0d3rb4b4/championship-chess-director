import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chess.js";
import { Recap } from "../src/server/recap.js";
import { boardFrame } from "../src/server/fixtures.js";
import { Store } from "../src/server/store.js";
import { Director } from "../src/server/director.js";
import { VariationScores } from "../src/server/variation-scores.js";
import { defaultStockfish, type LocalAnalysis } from "../src/shared/local-stockfish.js";

test("the local engine scores every candidate ahead of the spotlight and reuses its frozen line", async () => {
  const director = new Director();
  const early = director.advanceTo(20000);
  assert.equal(early.panel, "time");
  const spotlight = director.advanceTo(77000);
  const settings = { ...defaultStockfish, depth: 9 };
  const worker = new VariationScores();
  try {
    const moves = new Set(early.engines.flatMap(engine => engine.candidates.map(c => c.moves[0])));
    const end = Date.now() + 15000;
    let scores: LocalAnalysis | undefined;
    do {
      scores = worker.live(early, settings, 8);
      if (scores && [...moves].every(move => scores?.candidates[move]?.depth === settings.depth)) break;
      await sleep(20);
    } while (Date.now() < end);
    assert.deepEqual(new Set(Object.keys(scores!.candidates)), moves);
    for (const value of Object.values(scores!.candidates)) assert.equal(value.depth, settings.depth);
    const line = worker.live(spotlight, settings, 8)!.variation!;
    assert.equal(line.length, spotlight.scene.frames!.length);
    assert.ok(line.every(value => value && value.depth >= 8));
    assert.deepEqual(line[1], scores!.candidates[spotlight.scene.frames![1].san]);
    const moved = director.command("release-move");
    assert.equal(worker.live(moved, settings, 8), undefined);
  } finally { worker.stop(); }
});

test("archived games share a local search queue and recover completed analysis immediately on a new take", async () => {
  function archived(id: string, moves: string[]) {
    const board = new Chess();
    const startFen = board.fen();
    for (const san of moves) board.move(san);
    const recap = new Recap(id, { startFen, actual: boardFrame(board), moves, revision: 1,
      summary: { plies: moves.length, fen: board.fen(), observedAt: new Date(0).toISOString(),
        result: "1/2-1/2", lastSan: moves.at(-1)! } }, 0, { roots: [], samples: [], history: [] });
    recap.applyHistory([{ ply: 2, pawns: 0 }]);
    return recap;
  }
  const first = archived("one", ["e4", "e5"]), second = archived("two", ["d4", "d5"]);
  const games = [first, second], settings = { depth: 6, seconds: 1 };
  const store = new Store(":memory:");
  let worker = new VariationScores(store);
  try {
    const end = Date.now() + 15_000;
    let scores = worker.forRecaps(games, settings, "match");
    while (scores.byFen.size < 3 && Date.now() < end) {
      await sleep(20);
      scores = worker.forRecaps(games, settings, "match");
    }
    const fens = new Set(games.flatMap(game => game.playback.frames.slice(0, 2).map(frame => frame.fen)));
    assert.deepEqual(new Set(scores.byFen.keys()), fens);
    for (const game of games) {
      game.applyLocalScores(scores.byFen, scores.version);
      assert.equal(game.facts.white.quality.analysed, 1);
      assert.equal(game.facts.black.quality.analysed, 1);
    }
    worker.stop();
    worker = new VariationScores(store);
    assert.deepEqual(new Set(worker.forRecaps(games, settings, "match").byFen.keys()), fens);
    second.applyHistory([{ ply: 1, pawns: 1 }]);
    assert.ok(!worker.forRecaps(games, settings, "match").byFen.has(second.playback.frames[1].fen));
  } finally { worker.stop(); store.close(); }
});
