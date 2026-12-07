import assert from "node:assert/strict";
import test from "node:test";
import { loadCatalogue } from "../src/server/catalogue.js";
import { decodeBoundGame, gamePosition } from "../src/server/game-summary.js";
import { MatchHistory, matchFacts, type CompletedRound } from "../src/server/match-recap.js";
import { Recap } from "../src/server/recap.js";
import { Store } from "../src/server/store.js";
import { defaultStockfish } from "../src/shared/local-stockfish.js";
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
    completed.set(game.id, { game, result: position.summary.result!, recap });
  }
  const facts = matchFacts([first.white,first.black], games.slice(0, 3), completed);
  assert.deepEqual(facts.games.map(row => row.result), ["1-0", "1/2-1/2", null]);
  const game1 = facts.games[0], game2 = facts.games[1];
  assert.notEqual(game1.accuracy[0], game1.accuracy[1]);
  assert.deepEqual(game1.accuracy, [game2.accuracy[1], game2.accuracy[0]]);
  assert.deepEqual(facts.games[2].accuracy, [null, null]);
  assert.deepEqual(facts.games[2].analysed, [0, 0]);
  assert.equal(facts.overallAccuracy[0], facts.overallAccuracy[1]);
  assert.deepEqual(facts.longestThinks.map(row => row.elapsedMs), [21000,21000,17000,17000,12000]);
  assert.deepEqual(facts.longestThinks.slice(0, 2).map(row => [row.playerId, row.gameOrder, row.label]),
    [[first.black.id, 1, "2...gxh1=Q"], [second.black.id, 2, "2...gxh1=Q"]]);
  assert.equal(facts.latest?.game.id, second.id);
  assert.equal(facts.latest?.opening, "Local composition");
});

test("archived rounds respect the delay, correct a released result and leave unbound rounds blank", () => {
  const store = new Store(":memory:");
  const match = new MatchHistory(store, "fixture", 5000, first, fourth,
    [first, { ...second, binding: null }, third].map(game => ({ game, identity: game.id })));
  const add = (game: typeof first, result: NonNullable<GameSummary["result"]>, at: number) =>
    store.feedEvent(1, game.id, "archive", null, at, at, null, { position: final(game, result, 0), interrupted: false });
  const at = (now: number) => match.at(now, undefined, defaultStockfish).snapshot;
  try {
    add(first, "1-0", 1000);
    add(second, "0-1", 2000);
    add(third, "0-1", 3000);
    assert.deepEqual(at(4999).games.map(row => row.result), [null,null,null]);
    assert.deepEqual(at(6000).games.map(row => row.result), ["1-0",null,null]);
    assert.deepEqual(at(8000).games.map(row => row.result), ["1-0",null,"0-1"]);
    assert.equal(at(8000).slot, 0);
    assert.equal(at(20000).slot, 1);
    add(first, "1/2-1/2", 21000);
    assert.equal(at(24000).games[0].result, "1-0");
    assert.deepEqual(at(26000).games.map(row => row.result), ["1/2-1/2",null,"0-1"]);
    assert.equal(at(26000).latest?.game.id, third.id);
    assert.deepEqual(at(26000).longestThinks, []);
  } finally {
    match.stop();
    store.close();
  }
});
