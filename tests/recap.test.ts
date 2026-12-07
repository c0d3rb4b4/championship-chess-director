import assert from "node:assert/strict";
import test from "node:test";
import { Chess } from "chess.js";
import { loadCatalogue } from "../src/server/catalogue.js";
import { boardFrame } from "../src/server/fixtures.js";
import { decodeBoundGame, gameSummary } from "../src/server/game-summary.js";
import { Recap } from "../src/server/recap.js";
import { Store } from "../src/server/store.js";
import type { LiveAnalysis, ReleasedPosition } from "../src/shared/types.js";
import { finalResult, sans, score, startFen } from "./finished-game.js";

const mapped = loadCatalogue().games[2];
const game = { ...mapped, startFen, binding: { ...mapped.binding!, timeControl: undefined, elapsedTime: "pgn-emt" as const } };
const finishedAt = 1_000;

function position(moves: string[], done = false, revision = 1): ReleasedPosition {
  const board = new Chess(startFen);
  moves.forEach(san => board.move(san));
  const actual = boardFrame(board);
  return { startFen, actual, moves, revision, summary: { result: done ? finalResult : null,
    plies: moves.length, lastSan: moves.at(-1) ?? null, fen: actual.fen, observedAt: new Date(finishedAt).toISOString() } };
}

test("finished rundown is reproducible, preserves gaps and replays every accepted FEN, mover and SAN", () => {
  const pgn = score(game, sans.length, finalResult);
  const decoded = decodeBoundGame(game, pgn);
  const ordinary = decodeBoundGame({ ...game, binding: mapped.binding }, pgn);
  assert.equal(ordinary.elapsed, undefined);
  assert.equal(gameSummary(decoded).lastSan, "Rxa8");
  assert.deepEqual(decoded.elapsed?.map(({ ply, elapsedMs }) => [ply, elapsedMs]),
    [[1, 12000], [2, 5000], [4, 21000], [5, 0], [6, 17000]]);

  const final = { ...position(decoded.moves, true), opening: decoded.opening, elapsed: decoded.elapsed };
  const store = new Store(":memory:");
  try {
    const authority = (ply: number, at: number, done = false) =>
      store.feedEvent(1, game.id, "authority", null, at, at, null,
        { interrupted: false, position: done ? final : position(sans.slice(0, ply)) });
    const engine = (root: number, at: number, source: "sesse" | "leela", analysis: LiveAnalysis) =>
      store.feedEvent(1, game.id, source, root, at, at, null, { ...analysis, historyVerified: true });
    const first = authority(1, 10);
    engine(first, 11, "sesse", { line: ["O-O"], pawns: 0 });
    engine(first, 20, "sesse", { line: ["O-O"], pawns: 20 }); // next authority wins this tie
    const third = authority(3, 20);
    engine(third, 21, "leela", { line: ["gxh1=Q"], wdl: [25, 50, 25] });
    const id = authority(6, finishedAt, true);
    const journal = store.recapJournal(1, game.id, id, finishedAt);
    const make = () => new Recap(game.id, final, finishedAt, journal);
    const a = make(), b = make();
    const at = (ms: number) => {
      assert.deepEqual(a.at(finishedAt + ms), b.at(finishedAt + ms));
      return a.at(finishedAt + ms);
    };
    assert.equal(at(29_999).page, "result");
    assert.equal(at(30_000).page, "numbers");
    assert.equal(at(41_999).page, "numbers");
    const times = at(42_000);
    assert.equal(times.page, "time");
    const pending = { accuracy: null, analysed: 0, inaccuracies: 0, mistakes: 0, blunders: 0 };
    assert.deepEqual(times.white, { bookMoves: null, quality: pending, moves: 3, captures: 2, checks: 0, castling: "Queenside", pawns: 0, material: 5, promotions: 1, timedMoves: 2, totalMs: 12_000,
      longest: { label: "1.O-O-O", elapsedMs: 12_000 } });
    assert.deepEqual(times.black, { bookMoves: null, quality: pending, moves: 3, captures: 2, checks: 0, castling: "Kingside", pawns: 0, material: 5, promotions: 1, timedMoves: 3, totalMs: 43_000,
      longest: { label: "2...gxh1=Q", elapsedMs: 21_000 } });
    assert.equal(times.opening, "Local composition");
    assert.equal(times.samples[3].elapsedMs, undefined);
    const evals = at(57_000);
    assert.equal(evals.page, "evaluation");
    assert.equal(evals.samples[0].label, "0");
    assert.equal(evals.samples[0].pawns, undefined);
    assert.equal(evals.samples[1].pawns, 0);
    assert.equal(evals.samples[2].pawns, undefined);
    assert.deepEqual(evals.samples[3].wdl, [25, 50, 25]);
    const pgnMoves = new Chess();
    pgnMoves.loadPgn(pgn, { strict: true });
    const records = pgnMoves.history({ verbose: true });
    for (let ply = 0; ply <= records.length; ply++) {
      const frame = at(72_000 + 2_000 * ply).replay!;
      const move = records[ply - 1];
      assert.equal(frame.gameId, game.id);
      assert.equal(frame.ply, ply);
      assert.equal(frame.mover, move?.color);
      assert.equal(frame.frame.fen, move?.after ?? startFen);
      assert.equal(frame.frame.san, move?.san ?? "");
      assert.equal(frame.frame.from, move?.from);
      assert.equal(frame.frame.to, move?.to);
    }
    assert.equal(at(87_999).replay?.ply, 6);
    assert.equal(at(88_000).page, "result");
  } finally { store.close(); }
});

test("zero-ply results, final-root-only samples and corrected suffixes stay factual", () => {
  const empty = new Recap(game.id, position([], true), 0, { roots: [], samples: [], history: [] });
  assert.equal(empty.at(120_000).page, "result");
  const moves = sans.slice(0, 3);
  const final = position(moves, true, 2);
  const roots = [
    { id: 4, position: final, interrupted: false },
    { id: 3, position: position(moves, false, 2), interrupted: false },
    { id: 2, position: position(moves.slice(0, 1), false, 2), interrupted: false },
    { id: 1, position: position(moves.slice(0, 2)), interrupted: false },
  ];
  const recap = new Recap(game.id, final, 0, { roots, history: [{ root: 1, points: [{ ply: 2, wdl: [10, 80, 10] }] }], samples: [
    { root: 3, source: "sesse", analysis: { historyVerified: true, line: ["gxh1=Q"], pawns: .75 } },
    { root: 1, source: "sesse", analysis: { historyVerified: true, line: ["bxa8=Q"], pawns: 10 } },
  ] });
  assert.equal(recap.at(42_000).page, "replay");
  const samples = recap.at(42_000).samples;
  assert.equal(samples[2].pawns, undefined);
  assert.equal(samples[2].wdl, undefined);
  assert.equal(samples[3].pawns, .75);
});

test("a Black-to-move setup counts en passant and keeps its PGN full-move number", () => {
  const startFen = "4k3/8/8/8/3Pp3/8/8/4K3 b - d3 0 19";
  const game = new Chess(startFen);
  game.move("exd3");
  const actual = boardFrame(game);
  const recap = new Recap("black-first", { startFen, actual, moves: ["exd3"], revision: 1,
    summary: { result: "0-1", plies: 1, lastSan: "exd3", fen: actual.fen, observedAt: new Date(0).toISOString() } },
  0, { roots: [], samples: [], history: [] });
  assert.equal(recap.at(30_000).black.captures, 1);
  assert.equal(recap.at(30_000).white.moves, 0);
  assert.equal(recap.at(44_000).replay?.frame.moveLabel, "19...exd3");
});

test("only verified Sesse before-and-after evaluations grade moves; gaps and Leela WDL stay ungraded", () => {
  const recap = new Recap(game.id, position(sans.slice(0, 3)), 0, {
    roots: [{ id: 1, position: position([]), interrupted: false }],
    samples: [{ root: 1, source: "sesse", analysis: { line: [], pawns: 0 } }], history: [],
  });
  recap.applyHistory([{ ply: 0, wdl: [30, 50, 20] }, { ply: 1, pawns: 0, wdl: [10, 40, 50] }]);
  assert.equal(recap.facts.white.quality.accuracy, null);
  recap.applyHistory([{ ply: 2, pawns: 2, wdl: [0, 100, 0] }]);
  assert.equal(recap.facts.white.quality.analysed, 0);
  assert.equal(recap.facts.black.quality.blunders, 1);
  assert.equal(recap.accuracyTotals.black.count, 1);
  recap.applyHistory([{ ply: 0, pawns: 0 }]);
  assert.equal(recap.facts.white.quality.accuracy, 100);
  assert.equal(recap.accuracyTotals.white.count, 1); // No terminal engine evaluation for ply 3.
  recap.applyHistory([{ ply: 2, tablebase: "draw" }, { ply: 3, tablebase: "white" }]);
  assert.equal(recap.facts.samples[2].pawns, undefined);
  assert.equal(recap.facts.samples[2].tablebase, "draw");
  assert.equal(recap.facts.black.quality.accuracy, 100);
  assert.equal(recap.accuracyTotals.white.count, 2);
});
