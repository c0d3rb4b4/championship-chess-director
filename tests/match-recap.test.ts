import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { loadCatalogue } from "../src/server/catalogue.js";
import { decodeBoundGame, gamePosition } from "../src/server/game-summary.js";
import { MatchHistory, matchFacts, type CompletedRound } from "../src/server/match-recap.js";
import { Recap } from "../src/server/recap.js";
import { lichessSummary, published } from "./support/lichess-summary.js";
import { Store } from "../src/server/store.js";
import type { GameSummary } from "../src/shared/catalogue.js";
import { sans, score, startFen } from "./finished-game.js";

const games = loadCatalogue().games.slice(0, 4).map(game => ({
  ...game, startFen, binding: { ...game.binding!, elapsedTime: "pgn-emt" as const, timeControl: undefined },
}));
const [first, second, third, fourth] = games;
const emptyJournal = { samples: [], history: [], roots: [] };

function final(game: typeof first, result: NonNullable<GameSummary["result"]>, plies = sans.length) {
  const decoded = decodeBoundGame(game, score(game, plies, result));
  return gamePosition(game, decoded, 1000);
}

test("the ledger, accuracy and five longest moves use stable player identities across colour swaps", () => {
  const completed = new Map<string, CompletedRound>();
  for (const [i, game] of [first, second].entries()) {
    const position = final(game, i === 0 ? "1-0" : "1/2-1/2");
    const recap = new Recap(game.id, position, 1000, emptyJournal);
    recap.applyHistory(recap.playback.frames.map((_, ply) => ({ ply, pawns: ply >= 1 ? -2 : 0 })));
    completed.set(game.id, { game, result: position.summary.result!, recap, analysis: { white: published(80), black: published(96) } });
  }
  const facts = matchFacts([first.white,first.black], games.slice(0, 3), completed);
  assert.deepEqual(facts.games.map(row => row.result), ["1-0", "1/2-1/2", null]);
  const game1 = facts.games[0], game2 = facts.games[1];
  assert.notEqual(game1.accuracy[0], game1.accuracy[1]);
  assert.deepEqual(game1.accuracy, [game2.accuracy[1], game2.accuracy[0]]);
  assert.deepEqual(facts.games[2].accuracy, [null, null]);
  assert.deepEqual(facts.games[2].analysed, [0, 0]);
  assert.equal(facts.overallAccuracy[0], facts.overallAccuracy[1]);
  assert.equal(facts.analysis?.games, 2);
  assert.deepEqual(facts.analysis?.players.map(player => [player.inaccuracy, player.acpl]), [[2, 12], [2, 12]]);
  assert.deepEqual(facts.longestThinks.map(row => row.elapsedMs), [21000,21000,17000,17000,12000]);
  assert.deepEqual(facts.longestThinks.slice(0, 2).map(row => [row.playerId, row.gameOrder, row.label]),
    [[first.black.id, 1, "2...gxh1=Q"], [second.black.id, 2, "2...gxh1=Q"]]);
  assert.equal(facts.latest?.game.id, second.id);
  assert.equal(facts.latest?.opening, "Local composition");
});

test("match accuracy excludes games without published Lichess analysis", () => {
  const completed = new Map<string, CompletedRound>();
  for (const game of [first, second]) {
    const position = final(game, "1/2-1/2", 2);
    const recap = new Recap(game.id, position, 1000, emptyJournal);
    if (game === first) recap.applyHistory([{ ply: 0, pawns: 0 }, { ply: 1, pawns: -2 }, { ply: 2, pawns: -2 }]);
    else recap.applyHistory([{ ply: 0, wdl: [0, 100, 0] }, { ply: 1, wdl: [0, 100, 0] }]);
    completed.set(game.id, { game, result: position.summary.result!, recap,
      analysis: game === first ? { white: published(80), black: published(96) } : undefined });
  }
  const { games: rows, overallAccuracy } = matchFacts([first.white, first.black], games.slice(0, 2), completed);
  assert.deepEqual(rows.map(row => row.accuracySource), ["lichess", undefined]);
  assert.deepEqual(rows[1].accuracy, [null, null]);
  assert.deepEqual(rows[1].analysed, [0, 0]);
  assert.deepEqual(overallAccuracy, rows[0].accuracy);
});

test("archived rounds respect the delay, correct a released result and leave unbound rounds blank", () => {
  const store = new Store(":memory:");
  const match = new MatchHistory(store, 5000,
    [first, { ...second, binding: null }, third, fourth].map(game => ({ game, identity: game.id })), fourth, Date.now,
    {request: async () => new Response(null, {status:503})});
  const add = (game: typeof first, result: NonNullable<GameSummary["result"]>, at: number) =>
    store.feedEvent(1, game.id, "archive", null, at, at, null, { position: final(game, result, 0), interrupted: false });
  const at = (now: number) => match.at(now).snapshot;
  try {
    add(first, "1-0", 1000);
    add(second, "0-1", 2000);
    add(third, "0-1", 3000);
    assert.deepEqual(at(4999).games.map(row => row.result), []);
    assert.deepEqual(at(6000).games.map(row => row.result), ["1-0"]);
    assert.deepEqual(at(8000).games.map(row => row.result), ["1-0","0-1"]);
    assert.equal(at(8000).slot, 0);
    assert.equal(at(20000).slot, 1);
    add(first, "1/2-1/2", 21000);
    assert.equal(at(24000).games[0].result, "1-0");
    assert.deepEqual(at(26000).games.map(row => row.result), ["1/2-1/2","0-1"]);
    assert.equal(at(26000).latest?.game.id, third.id);
    assert.deepEqual(at(26000).longestThinks, []);
  } finally {
    match.stop();
    store.close();
  }
});

test("the persisted round and overall recap can be served read-only with the original Sesse request offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sesse-recap-"));
  const path = join(dir, "recap.sqlite");
  const rounds = [first, second].map(game => ({ game, identity: game.id }));
  const position = final(first, "1-0", 2);
  const names = first.binding.sessePlayers!;
  let clock = 5000, calls = 0;
  let store = new Store(path);
  const open = () => new MatchHistory(store, 2000, rounds, second, () => clock, { request: async input => {
    if (new URL(String(input)).pathname.startsWith("/api/study/"))
      return lichessSummary(score(first, 2, "1-0"), first.binding!.chapterId);
    if (new URL(String(input)).hostname !== "analysis.sesse.net") return new Response(null, { status: 404 });
    calls++;
    return Response.json({ position: { player_w: names.white, player_b: names.black, fen: position.actual.fen, history: position.moves },
      score_history: { 0: ["cp", 0], 1: ["cp", -200] }, score: ["T", 0] });
  } });
  let match = open();
  try {
    const root = store.feedEvent(1, first.id, "archive", null, 3000, 5000, null, { position, interrupted: false });
    assert.deepEqual(match.at(clock).snapshot.games[0].accuracy, [null, null]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(store.historyAfter(root, 0, 6999), []);
    clock = 7000;
    const snapshot = match.at(clock).snapshot;
    assert.deepEqual(snapshot.games[0].analysed, [1, 1]);
    assert.equal(snapshot.latest?.samples[2].tablebase, "white");
    assert.deepEqual(store.cachedRound(root, 2000, clock)?.facts.white, snapshot.latest?.white);
    match.stop();
    store.close();
    const inspect = new DatabaseSync(path);
    inspect.exec(`CREATE TRIGGER detect_round_recalculation BEFORE INSERT ON recap_rounds
      BEGIN SELECT RAISE(ABORT, 'Unexpected round recomputation'); END;
      CREATE TRIGGER detect_match_recalculation BEFORE INSERT ON recap_matches
      BEGIN SELECT RAISE(ABORT, 'Unexpected match recomputation'); END;`);
    inspect.close();
    store = new Store(path);
    match = open();
    assert.deepEqual(match.at(clock).snapshot, JSON.parse(JSON.stringify(snapshot)));
    assert.equal(calls, 1);
  } finally {
    match.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy Sesse mate rows are refetched because the old journal lost the winning colour", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sesse-legacy-"));
  const path = join(dir, "legacy.sqlite"), store = new Store(path), old = new DatabaseSync(path);
  try {
    const root = store.feedEvent(1, first.id, "archive", null, 0, 0, null, { position: final(first, "1-0", 2), interrupted: false });
    old.prepare("INSERT INTO feed_events(epoch, identity, source, root, received_ms, eligible_ms, payload) VALUES(1,?, 'history',?,0,0,?)")
      .run(first.id, root, JSON.stringify([{ ply: 0, pawns: 0 }, { ply: 1, mate: 2 }, { ply: 2, mate: 4, wdl: [0, 0, 100] }]));
    store.feedEvent(1, first.id, "history", root, 1, 1, null, [{ ply: 1, mate: -2 }]);
    assert.deepEqual(store.historyAfter(root, 0, 1).flatMap(batch => batch.points),
      [{ ply: 0, pawns: 0 }, { ply: 2, wdl: [0, 0, 100] }, { ply: 1, mate: -2 }]);
  } finally {
    old.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a completed sparse Sesse scan resumes from its cached positions across a retake and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sesse-sparse-"));
  const path = join(dir, "sparse.sqlite"), position = final(first, "1-0", 2);
  const rounds = [first, second].map(game => ({ game, identity: game.id }));
  let now = 1000, calls = 0, store = new Store(path);
  const stats = () => new MatchHistory(store, 0, rounds, second, () => now, { request: async input => {
    if (new URL(String(input)).hostname === "analysis.sesse.net") calls++;
    return new Response(null, { status: 404 });
  } });
  const add = (epoch: number) => store.feedEvent(epoch, first.id, "archive", null, now, now, null, { position, interrupted: false });
  let match = stats();
  try {
    add(1);
    match.at(now);
    const until = Date.now() + 3_000;
    while (!store.archiveScan(first.id, position.moves)?.fastDone && Date.now() < until) await sleep(25);
    assert.equal(calls, 3);
    assert.equal(store.archiveScan(first.id, position.moves)?.checked.length, 3);
    now += 1_000;
    match.at(now);
    await sleep(0);
    assert.equal(calls, 3);
    match.stop();
    store.close();
    store = new Store(path);
    now += 120_000;
    add(2);
    match = stats();
    const game = match.at(now).snapshot.games[0];
    assert.deepEqual(game.accuracy, [null, null]);
    await sleep(0);
    assert.equal(calls, 3);
  } finally {
    match.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
