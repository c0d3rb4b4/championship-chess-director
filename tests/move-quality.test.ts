import assert from "node:assert/strict";
import test from "node:test";
import { Chess } from "chess.js";
import { gameNumbers } from "../src/server/game-numbers.js";
import { moveQuality, pooledAccuracy } from "../src/server/move-quality.js";

function line(sans: string, fen?: string) {
  const board = new Chess(fen);
  return sans.split(" ").map(san => board.move(san));
}

test("both sides use their own win loss, the three Lichess cutoffs and a weighted/harmonic game accuracy", () => {
  const moves = line("e4 e5 Nf3 Nc6 Bb5 a6");
  const points = [0, -0.6, 0.6, -1.4, -1.4, -1.4, -1.4].map(pawns => ({ pawns }));
  const { white, black } = gameNumbers(moves, [], points);
  assert.deepEqual([white.bookMoves, black.bookMoves], [3, 3]);
  assert.deepEqual([white.quality.inaccuracies, white.quality.mistakes, white.quality.blunders], [1, 0, 1]);
  assert.deepEqual([black.quality.inaccuracies, black.quality.mistakes, black.quality.blunders], [0, 1, 0]);
  assert.equal(white.quality.accuracy?.toFixed(2), "60.64");
  assert.equal(black.quality.accuracy?.toFixed(2), "75.25");

  const partial = moveQuality(moves, [points[0], undefined, ...points.slice(2)]);
  assert.deepEqual([partial.white.analysed, partial.black.analysed], [2, 2]);
  assert.equal(partial.black.accuracy, 100);
  assert.equal(moveQuality(moves, []).white.accuracy, null);
});

test("allowing, losing or keeping a forced mate is graded from the mover's side", () => {
  const moves = line("f3 e5 g4 Qh4#");
  const result = moveQuality(moves, [{ pawns: 0 }, { pawns: 0 }, { pawns: 0 }, { mate: -1 }]);
  assert.equal(result.white.blunders, 1);
  assert.equal(result.black.accuracy, 100);
  assert.equal(result.black.analysed, 1); // A missing terminal engine evaluation remains missing.
  const confirmed = moveQuality(moves, [undefined, undefined, undefined, { mate: -1 }, { mate: 0 }]);
  assert.equal(confirmed.black.analysed, 1);
  assert.equal(confirmed.black.accuracy, 100);
  const black = line("e5", "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1");
  assert.equal(moveQuality(black, [{ mate: -2 }, { pawns: -8 }]).black.mistakes, 1);
  assert.equal(moveQuality(black, [{ mate: -2 }, { mate: 1 }]).black.blunders, 1);
  assert.equal(moveQuality(black, [{ pawns: 11 }, { mate: 3 }]).black.inaccuracies, 1);
});

test("Sesse tablebase results preserve forced wins and detect a dropped win without fabricating a mate", () => {
  const moves = line("e4 e5 Nf3 Nc6 Bb5");
  const quality = moveQuality(moves, [{ tablebase: "white" }, { mate: 4 }, { tablebase: "white" },
    { tablebase: "draw" }, { tablebase: "black" }, { tablebase: "black" }]);
  assert.deepEqual([quality.white.analysed, quality.black.analysed], [3, 2]);
  assert.deepEqual([quality.white.blunders, quality.black.blunders], [1, 0]);
  assert.equal(quality.black.accuracy, 100);
  assert.ok(quality.white.accuracy! < 65);
});

test("opening membership follows the played position and stops on the first unlisted move", () => {
  for (const order of ["d4 Nf6 c4 e6 Nf3 d5 Nc3", "d4 d5 c4 e6 Nc3 Nf6 Nf3"]) {
    const stats = gameNumbers(line(order), []);
    assert.deepEqual([stats.white.bookMoves, stats.black.bookMoves], [4, 3]);
  }
  const leftBook = gameNumbers(line("e4 e5 Ke2 Ke7 Ke1 Ke8 Nf3"), []);
  assert.deepEqual([leftBook.white.bookMoves, leftBook.black.bookMoves], [2, 1]);
  const custom = gameNumbers(line("Kf3", "8/8/8/7k/8/8/4K3/8 w - - 0 1"), []);
  assert.equal(custom.white.bookMoves, null);
});

test("match accuracy pools move weights and reciprocals for the same player through colour swaps", () => {
  const moves = line("e4 e5 Nf3 Nc6 Bb5 a6");
  const first = moveQuality(moves, [0, -.6, .6, -1.4, -1.4, -1.4, -1.4].map(pawns => ({ pawns })));
  const second = moveQuality(moves.slice(0, 2), [0, 0, 0].map(pawns => ({ pawns })));
  const gap = moveQuality(moves, []);
  assert.equal(pooledAccuracy([gap.totals.white]), null);
  assert.equal(pooledAccuracy([first.totals.white, gap.totals.white]), first.white.accuracy);
  assert.equal(pooledAccuracy([first.totals.white, second.totals.black])?.toFixed(2), "64.56");
});
