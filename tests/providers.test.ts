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
  const history = [{ ply: 0, pawns: .13 }, { ply: 1, pawns: 0 }, { ply: 2, tablebase: "draw" }, { ply: 3, mate: -4 }];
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

test("Sesse's uppercase and lowercase mate types preserve the winning side in live and archive evaluations", () => {
  const capture = new SesseReplay(game);
  const response = {
    ...full, score: ["m", 18], score_history: { 0: ["M", 21] },
    refutation_lines: { c5: { pv: ["c5"], depth: 21, score: ["M", 4] } },
  };
  const result = capture.receive("1", undefined, response, 100,
    points => assert.deepEqual(points, [{ ply: 0, mate: 21 }, { ply: 1, mate: -18 }]));
  assert.equal(result?.principal.score?.value, -18);
  assert.equal(result?.alternatives[0].score?.value, 4);
});

test("Sesse's tablebase score types preserve exact outcomes without inventing a mate distance or pawn score", () => {
  const source = new SesseReplay(game);
  const raw = { ...full, score_history: { 0: ["T", 31] }, score: ["t", 23] };
  source.receive("1", undefined, raw, 0, points => assert.deepEqual(points, [
    { ply: 0, tablebase: "white" }, { ply: 1, tablebase: "black" },
  ]));
  source.receive("2", undefined, { ...raw, score_history: { 0: ["T", 31, "≥"] }, score: ["d", null] },
    1, points => assert.deepEqual(points, [{ ply: 1, tablebase: "draw" }]));
});

test("a bound successor can recover earlier scores when the corresponding position files are unavailable", async () => {
  const { fetchSesseHistory } = await import("../src/server/providers/sesse.js");
  const { wirePositions } = await import("../src/server/providers/game.js");
  const record = { ...decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 2. Nf3 *")), result: "1/2-1/2" };
  const positions = [binding.startFen, ...wirePositions(record).map(p => p.fen)];
  for (const playersMatch of [true, false]) {
    const reads: number[] = [], reports: unknown[] = [];
    await fetchSesseHistory(record, async input => {
      const ply = Number(new URL(String(input)).pathname.match(/move(\d+)-/)![1]);
      reads.push(ply);
      if (ply === 1) return new Response(null, { status: 500 });
      return Response.json({
        position: { player_w: "Alpha", player_b: ply !== 2 || playersMatch ? "Beta" : "Other", fen: positions[ply], history: record.moves.slice(0, ply) },
        score: ["cp", 14],
        score_history: ply === 2 ? { 1: ["cp", 23] } : {},
      });
    }, new AbortController().signal, points => reports.push(...points), new Set([1]));
    assert.deepEqual([...new Set(reads)], [3, 1, 2]);
    assert.deepEqual(reports, playersMatch ? [{ ply: 1, pawns: .23 }] : []);
  }
});

test("the completed-game snapshot can fill missing scores even with a previously cached final position", async () => {
  const { fetchSesseHistory } = await import("../src/server/providers/sesse.js");
  const finished = { ...game, result: "1-0" };
  const urls: string[] = [];
  const transport: typeof fetch = async input => {
    urls.push(String(input));
    return Response.json({ ...full, score_history: { 0: ["cp", 16] } });
  };
  const reported: unknown[] = [];
  const result = await fetchSesseHistory(finished, transport, new AbortController().signal,
    points => reported.push(...points), new Set([0]));
  assert.equal(result, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/history\/move1-/);
  assert.deepEqual(reported, [{ ply: 0, pawns: .16 }]);
});

test("the exhaustive archive pass recovers a non-adjacent score and reuses completed probes", async () => {
  const { fetchSesseHistory } = await import("../src/server/providers/sesse.js");
  const { wirePositions } = await import("../src/server/providers/game.js");
  const record = { ...decodeGame(binding, "event-pgn", "r1", pgn.replace(/\*$/, "e5 2. Nf3 Nc6 3. Bb5 *")), result: "1-0" };
  const positions = [binding.startFen, ...wirePositions(record).map(p => p.fen)];
  const checked = new Set<number>(), reads: number[] = [], reports: unknown[] = [];
  let failOnce = true;
  const transport: typeof fetch = async input => {
    const ply = Number(new URL(String(input)).pathname.match(/move(\d+)-/)![1]);
    reads.push(ply);
    if (ply === 1 && failOnce) throw Error("Network unavailable");
    if (ply === 1 || ply === 2) return new Response(null, { status: 404 });
    return Response.json({
      position: { player_w: "Alpha", player_b: "Beta", fen: positions[ply], history: record.moves.slice(0, ply) },
      score: ["cp", 11], score_history: ply === 4 ? { 1: ["cp", 31] } : {},
    });
  };
  const run = (deep: boolean) => fetchSesseHistory(record, transport, new AbortController().signal,
    points => reports.push(...points), new Set([1]), { deep, checked, checkedPly: ply => checked.add(ply) });
  await assert.rejects(run(false), /Incomplete Sesse archive response/);
  assert.deepEqual([...new Set(reads)], [5, 1, 2]);
  assert.deepEqual([...checked], [5, 2]);
  failOnce = false;
  reads.length = 0;
  assert.equal(await run(true), true);
  assert.deepEqual([...new Set(reads)], [1, 3, 4]);
  assert.deepEqual(reports, [{ ply: 1, pawns: .31 }]);
});

test("archive backoff covers other rounds with the same transport and missing files remain recoverable", async () => {
  const { fetchSesseHistory, SesseArchiveRetryError } = await import("../src/server/providers/sesse.js");
  let reads = 0;
  const transport: typeof fetch = async () => {
    reads++;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  };
  const signal = new AbortController().signal;
  const limited = (error: unknown) => error instanceof SesseArchiveRetryError &&
    error.retryAfterMs > 110_000 && error.retryAfterMs <= 120_000;
  for (const position of [game, { ...game, binding: { ...binding, round: "2" } }])
    await assert.rejects(fetchSesseHistory(position, transport, signal, () => assert.fail()), limited);
  assert.equal(reads, 1);
  const reported: unknown[] = [];
  const result = await fetchSesseHistory(game, async input => String(input).includes("move0-") ?
    Response.json({ position: { player_w: "Alpha", player_b: "Beta", fen: binding.startFen, history: [] }, score: ["cp", 12] }) :
    new Response("not a JSON document"), signal, points => reported.push(...points));
  assert.equal(result, true);
  assert.deepEqual(reported, [{ ply: 0, pawns: .12 }]);
});

test("a persistently unavailable terminal file does not block earlier positions after provider backoff", async t => {
  const { fetchSesseHistory, SesseArchiveRetryError } = await import("../src/server/providers/sesse.js");
  const clock = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, "now", () => clock() + offset);
  const reads: number[] = [], reports: unknown[] = [];
  const transport: typeof fetch = async input => {
    const ply = Number(new URL(String(input)).pathname.match(/move(\d+)-/)![1]);
    reads.push(ply);
    if (ply === 1) return new Response(null, { status: 503 });
    return Response.json({ position: { player_w: "Alpha", player_b: "Beta", fen: binding.startFen, history: [] },
      score: ["cp", 12] });
  };
  const run = () => fetchSesseHistory({ ...game, result: "1-0" }, transport, new AbortController().signal,
    points => reports.push(...points));
  for (let pass = 0; pass < 3; pass++) {
    await assert.rejects(run(), SesseArchiveRetryError);
    offset += 61_000;
  }
  assert.deepEqual(reads, [1, 1, 0, 1]);
  assert.deepEqual(reports, [{ ply: 0, pawns: .12 }]);
});
