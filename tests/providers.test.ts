import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POSITION } from "chess.js";
import { decodeGame, type Binding } from "../src/server/providers/game.js";
import { SesseReplay } from "../src/server/providers/sesse.js";
import { LeelaReplay } from "../src/server/providers/leela.js";

// Original wire-shaped examples. IDs, values and player names are synthetic.
const binding: Binding = { authority: "event-pgn", gameId: "r1", event: "Example", round: "1",
  whiteId: "101", blackId: "102", startFen: DEFAULT_POSITION, clockConvention: "post-move" };
const pgn = '[Event "Example"]\n[Round "1"]\n[White "Alpha"]\n[Black "Beta"]\n[WhiteFideId "101"]\n[BlackFideId "102"]\n\n1. e4 {[%clk 0:09:58]} *';
const game = decodeGame(binding, "event-pgn", "r1", pgn);
const full = { position: { player_w: "Alpha", player_b: "Beta", fen: game.fen, history: ["e4"] }, pv: ["e5"], depth: 30, nodes: 320,
  score: ["cp", 25], refutation_lines: { c5: { pv: ["c5"], depth: 19, score: ["m", -3, "<="] } } };

test("authority binding includes event, round, identities, start and source", () => {
  for (const change of [{ event: "Other" }, { round: "2" }, { whiteId: "102" },
      { startFen: game.fen }, { gameId: "other" }, { authority: "fallback" }])
    assert.throws(() => decodeGame({ ...binding, ...change }, "event-pgn", "r1", pgn));
  assert.deepEqual(game.moves, ["e4"]);
  assert.equal(game.result, undefined);
  assert.equal(game.clocks[0].seconds, 598);
  assert.deepEqual(decodeGame({ ...binding, clockConvention: "unknown" }, "event-pgn", "r1", pgn).clocks, []);
});

test("Sesse full, incremental update, heartbeat, loss of base and full recovery", () => {
  const source = new SesseReplay(game);
  const initial = source.receive("1", undefined, full, 100)!;
  assert.equal(initial.principal.score?.value, 0.25);
  assert.deepEqual(initial.alternatives[0], { pv: ["c5"], depth: 19,
    score: { unit: "mate", value: -3, bound: "<=" } });
  assert.equal(game.result, undefined);
  const delta = [[["nodes"], 555], [["pv", 1], "Nf3"]];
  const revised = source.receive("2", "1", delta, 105)!;
  assert.deepEqual(revised.principal.pv, ["e5", "Nf3"]);
  assert.deepEqual(source.receive("2", "1", delta, 110), revised);
  source.receive("3", "2", [[["heartbeat"], 120]], 120);
  assert.equal(source.lastWorkMs, 105);
  assert.throws(() => source.receive("5", "4", [], 130), /Full snapshot/);
  assert.throws(() => source.receive("6", "5", [], 140), /Full snapshot/);
  source.receive("7", undefined, full, 150);
  assert.throws(() => source.receive("8", "7", [[["pv"], ["e4"]]], 160));
  assert.throws(() => source.receive("9", "8", [], 170));
  source.receive("10", undefined, full, 180);
  source.disconnect();
  assert.throws(() => source.receive("11", "10", [], 190));
  assert.deepEqual(source.receive("12", undefined, full, 200), initial);
  assert.equal(source.receive("13", undefined, { ...full, position: { ...full.position, history: [] } }, 210), undefined);
});

test("Leela partial frames preserve candidates and reject stale subscriptions or mismatched roots", () => {
  const source = new LeelaReplay();
  const receive = source.subscribe(7, game);
  const positions = [{ gameId: 7, ply: 1, fen: game.fen }];
  const update = (evalId: number, pvUci: string) => [{ gameId: 7, ply: 1, evalId,
    variations: [{ pvUci, nodes: 100, scoreW: 7000, scoreD: 6000, scoreB: 5000 }] }];
  assert.equal(receive({ evaluations: update(1, "e7e5") }), undefined);
  receive({ positions, evaluations: [{ gameId: 7, ply: 1, evalId: 0, variations: [{ nodes: 20 }] }, ...update(1, "e7e5")] });
  const both = receive({ evaluations: update(2, "c7c5") });
  assert.deepEqual(both?.candidates, [{ pv: ["e5"], evalId: 1, nodes: 100 }, { pv: ["c5"], evalId: 2, nodes: 100 }]);
  assert.deepEqual(receive({ games: [{ gameId: 8 }] }), both);
  assert.throws(() => receive({ evaluations: update(3, "e2e4") }));
  assert.deepEqual(receive({ status: {} }), both);
  assert.equal(receive({ positions: [{ ...positions[0], fen: DEFAULT_POSITION }] }), undefined);
  source.disconnect();
  assert.equal(receive({ positions }), undefined);
  const switched = source.subscribe(8, game);
  assert.equal(receive({ positions }), undefined);
  assert.equal(switched({ positions, evaluations: update(1, "e7e5") }), undefined);
});

test("Sesse accepts explicitly bound display names and decimal-string search counts", () => {
  const bound = { ...game, binding: { ...binding, sessePlayers: { white: "A.", black: "Beta" } } };
  const wire = { ...full, position: { ...full.position, player_w: "A." }, depth: "30", nodes: "320",
    refutation_lines: { c5: { ...full.refutation_lines.c5, depth: "19" } } };
  const source = new SesseReplay(bound);
  const result = source.receive("1", undefined, wire, 0)!;
  assert.equal(result.nodes, 320);
  assert.equal(result.principal.depth, 30);
  assert.equal(result.alternatives[0].depth, 19);
  assert.throws(() => new SesseReplay(game).receive("1", undefined, wire, 0));
  assert.equal(source.receive("2", undefined, { ...wire, nodes: "9e3" }, 1)?.nodes, undefined);
});

test("Sesse can advance before the authority without emitting future analysis", () => {
  const source = new SesseReplay(game);
  const advanced = decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 *"));
  source.receive("1", undefined, full, 100);
  const next = { ...full, position: { ...full.position, fen: advanced.fen, history: advanced.moves },
    pv: ["Nf3"], refutation_lines: {} };
  assert.equal(source.receive("2", "1", [[[], next]], 110), undefined);
  assert.equal(source.lastWorkMs, 100);
  source.setGame(advanced);
  assert.equal(source.lastWorkMs, undefined);
  const matching = source.receive("3", "2", [[["nodes"], 420]], 120);
  assert.deepEqual(matching?.principal.pv, ["Nf3"]);
  assert.equal(matching?.nodes, 420);
  assert.equal(source.lastWorkMs, 120);
});

test("same-evaluation Leela patches preserve omitted work and require a fresh match after divergence", () => {
  const receive = new LeelaReplay().subscribe(7, game);
  const ids = { gameId: 7, ply: game.moves.length };
  receive({ positions: [{ ...ids, fen: game.fen }], evaluations: [
    { ...ids, evalId: 3, variations: [{ pvUci: "e7e5", nodes: 100 }] }] });
  const patch = receive({ positions: [{ ...ids, scoreW: 300 }],
    evaluations: [{ ...ids, evalId: 3, variations: [{ pvUci: "e7e5 g1f3" }] }, { ...ids, evalId: 3, nodes: 110 }] });
  assert.deepEqual(patch?.candidates, [{ pv: ["e5", "Nf3"], evalId: 3, nodes: 100 }]);
  assert.equal(receive({ positions: [{ ...ids, fen: binding.startFen }] }), undefined);
  assert.equal(receive({ positions: [{ ...ids, nodes: 120 }] }), undefined);
});

test("Sesse score_history uses the position before each move, including zero and sparse versioned updates", () => {
  const authority = decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 2. Nf3 Nc6 3. Bb5 a6 *"));
  const snapshot = {
    position: { player_w: "Alpha", player_b: "Beta", fen: authority.fen, history: authority.moves },
    pv: ["Ba4"], score: ["cp", -36],
    score_history: { 0: ["cp", 13], 1: ["cp", 0], 2: ["d", null], 3: ["m", -4], 4: ["cp", 12, "≥"],
      5: ["cp", "bad"], 6: ["cp", 999], "-1": ["cp", 999], "01": ["cp", 999] },
  };
  const decoder = new SesseReplay(authority);
  const history = [{ ply: 0, pawns: .13 }, { ply: 1, pawns: 0 }, { ply: 2, pawns: 0 }, { ply: 3, mate: -4 }];
  const root = decoder.receive("1", undefined, snapshot, 0, points => assert.deepEqual(points, [...history, { ply: 6, pawns: -.36 }]));
  assert.equal(root?.principal.score?.value, -.36);
  decoder.receive("2", "1", [[["score_history", "5"], ["cp", -23]]], 1, points =>
    assert.deepEqual(points, [...history, { ply: 5, pawns: -.23 }, { ply: 6, pawns: -.36 }]));
  decoder.receive("3", "2", [[["position", "history"], []]], 2, () => assert.fail("Wrong authority path"));
});

test("Leela history assembles game-bound root tuples across frames and releases only a proven prefix", async () => {
  const { LeelaPositions } = await import("../src/server/providers/score-history.js");
  const { wirePositions } = await import("../src/server/providers/game.js");
  const authority = decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 *"));
  const [one, two] = wirePositions(authority);
  const positions = new LeelaPositions(authority);
  const read = (...rows: object[]) => positions.receive(8, rows);
  const scores = { scoreW: 200, scoreD: 650, scoreB: 150 };
  const start = { gameId: 8, ply: 0, fen: binding.startFen, ...scores };
  const last = { gameId: 8, ply: 2, fen: two.fen, moveUci: two.uci, ...scores };
  assert.deepEqual(read({ ...start, gameId: 9 }, last).points, []);
  assert.deepEqual(read(start).points, [{ ply: 0, wdl: [20, 65, 15] }]);
  const first = { gameId: 8, ply: 1, fen: one.fen, moveUci: one.uci, ...scores };
  assert.equal(read(first).points.length, 3);
  assert.deepEqual(read({ gameId: 8, ply: 1, scoreW: 180, scoreD: 670 }).points[1], { ply: 1, wdl: [18, 67, 15] });
  assert.deepEqual(read({ ...first, moveUci: "d2d4" }).points, [{ ply: 0, wdl: [20, 65, 15] }]);
  assert.equal(read({ ...start, fen: two.fen }, first, last).verified, false);
  assert.equal(read(start, { ...first, scoreW: -1 }).points.some(p => p.ply === 1), false);
});

test("a cold Sesse archive reads only missing positions and checks their full path", async () => {
  const { fetchSesseHistory } = await import("../src/server/providers/sesse.js");
  const { wirePositions } = await import("../src/server/providers/game.js");
  const record = decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 2. Nf3 *"));
  const path = [binding.startFen, ...wirePositions(record).map(p => p.fen)];
  const lookedUp: number[] = [];
  const values = new Map<number, number | undefined>();
  const found = await fetchSesseHistory(record, async input => {
    const ply = Number(new URL(String(input)).pathname.match(/move(\d+)-/)![1]);
    lookedUp.push(ply);
    // A transposition or a different round at the same FEN cannot fill a gap.
    const history = ply === 2 ? ["d4", "d5"] : record.moves.slice(0, ply);
    return Response.json({ position: { player_w: "Alpha", player_b: "Beta", history, fen: path[ply] },
      score: ["cp", 10 * ply], ...(ply === 3 && { score_history: { 0: ["cp", 16] } }) });
  }, new AbortController().signal, points => {
    for (const point of points) values.set(point.ply, point.pawns);
  });
  assert.ok(found);
  assert.deepEqual([...values], [[0, .16], [3, .3], [1, .1]]);
  assert.deepEqual([...new Set(lookedUp)], [3, 2, 1]);
});
