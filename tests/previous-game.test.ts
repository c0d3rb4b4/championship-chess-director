import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { CatalogueGame } from "../src/shared/catalogue.js";
import { loadCatalogue } from "../src/server/catalogue.js";
import { decodeBoundGame, type fetchGameRecord } from "../src/server/game-summary.js";
import { PreviousGame } from "../src/server/previous-game.js";
import { Store } from "../src/server/store.js";

function rounds() {
  return loadCatalogue().games.map(game => ({ ...game, scheduledStart: null }));
}

function score(game: CatalogueGame, moves: string) {
  const result = moves.split(" ").at(-1);
  const b = game.binding!;
  const pgn = `[Event "${b.events[0]}"]
[Round "${b.pgnRound}"]
[White "${game.white.name}"]
[Black "${game.black.name}"]
[WhiteFideId "${game.white.id}"]
[BlackFideId "${game.black.id}"]
[GameURL "https://lichess.org/broadcast/test/round/${b.roundId}/${b.chapterId}"]
[Result "${result}"]

${moves}`;
  return { decoded: decodeBoundGame(game, pgn), pgn };
}

test("previous replay waits for eligibility, skips open or invalid records and adopts a newer zero-ply final", async () => {
  const [older, invalid, latest] = rounds();
  const candidates = [latest, invalid, older].map(game => ({ game, identity: game.id }));
  const store = new Store(":memory:");
  let now = 1000, latestResult = "*";
  const reads: string[] = [];
  const request: typeof fetchGameRecord = async game => {
    reads.push(game.id);
    if (game.id === latest.id) return score(game, latestResult);
    if (game.id === invalid.id) return score(game, "1. e5 1-0"); // Illegal for White.
    return score(game, "1. Nf3 Nf6 1/2-1/2");
  };
  const archive = new PreviousGame(store, 1, 60_000, candidates, () => now, request);
  try {
    for (let i = 0; i < 3; i++) {
      now = 1000 + i * 1000;
      archive.tick(now, true);
      assert.equal(archive.at(now), undefined);
      await setImmediate();
    }
    assert.deepEqual(reads, [latest.id, invalid.id, older.id]);
    assert.equal(archive.at(62_999), undefined);
    const initial = archive.at(63_000)!;
    assert.equal(initial.game.id, older.id);
    assert.equal(initial.replay?.ply, 0);
    assert.equal(archive.at(65_000)?.replay?.frame.san, "Nf3");
    assert.equal(archive.at(67_000)?.replay?.frame.san, "Nf6");
    assert.equal(archive.at(70_999)?.replay?.ply, 2);
    assert.equal(archive.at(71_000)?.replay?.ply, 0);

    now = 72_000;
    latestResult = "1-0";
    archive.tick(now, true);
    assert.equal(archive.at(now)?.game.id, older.id);
    await setImmediate();
    assert.equal(archive.at(131_999)?.game.id, older.id);
    const upgraded = archive.at(132_000)!;
    assert.equal(upgraded.game.id, latest.id);
    assert.equal(upgraded.result, "1-0");
    assert.equal(upgraded.replay, undefined);
    assert.deepEqual(reads, [latest.id, invalid.id, older.id, latest.id]);
  } finally {
    archive.stop();
    store.close();
  }
});

test("a late archive response after switching cannot write or restore the superseded replay", async () => {
  const game = rounds()[2];
  const store = new Store(":memory:");
  let finish!: (result: Awaited<ReturnType<typeof fetchGameRecord>>) => void;
  const archive = new PreviousGame(store, 1, 0, [{ game, identity: game.id }], () => 10_000,
    async () => new Promise(resolve => { finish = resolve; }));
  try {
    archive.tick(10_000, true);
    assert.equal(archive.at(10_000), undefined);
    archive.stop();
    finish(score(game, "1. d4 d5 1/2-1/2"));
    await setImmediate();
    assert.equal(store.archiveAt(game.id, 10_000, 0), undefined);
    assert.equal(archive.at(10_000), undefined);
  } finally { store.close(); }
});

test("match points follow player IDs through colour swaps and wait for every prior result to clear the delay", async () => {
  const [first, second, third] = rounds();
  const store = new Store(":memory:");
  let now = 1000;
  const archive = new PreviousGame(store, 1, 5000,
    [second, first].map(game => ({ game, identity: game.id })), () => now,
    async game => score(game, game.id === first.id ? "1. e4 e5 1/2-1/2" : "1. d4 d5 0-1"));
  try {
    archive.tick(now, true);
    assert.equal(archive.scoreBefore(third, now), undefined);
    await setImmediate();
    now += 1000;
    archive.tick(now, true);
    assert.equal(archive.scoreBefore(third, now), undefined);
    await setImmediate();
    assert.equal(archive.scoreBefore(third, 6000), undefined);
    assert.deepEqual(archive.scoreBefore(third, 7000), { white: 1.5, black: .5 });
  } finally { archive.stop(); store.close(); }
});

test("archive backfill crosses an unbound round and the score tracks released corrections", async () => {
  const [first, second, third, fourth] = rounds();
  const store = new Store(":memory:");
  let now = 1000;
  const reads: string[] = [];
  const archive = new PreviousGame(store, 1, 0, [third, first].map(game => ({ game, identity: game.id })),
    () => now, async game => {
      reads.push(game.id);
      return score(game, "1. e4 e5 1-0");
    });
  try {
    for (let i = 0; i < 3; i++) {
      archive.tick(now, true);
      assert.equal(archive.scoreBefore(fourth, now), undefined);
      await setImmediate();
      now += 1000;
    }
    assert.deepEqual(reads, [third.id, first.id]);
    const before = new PreviousGame(store, 2, 0, [{ game: first, identity: first.id }], () => now,
      async game => score(game, "1. e4 e5 1-0"));
    try {
      assert.deepEqual(before.scoreBefore(second, now), { white: 0, black: 1 });
      const prior = store.archiveAt(first.id, now, 0)!.position!;
      prior.summary.result = "1/2-1/2";
      store.feedEvent(2, first.id, "archive", null, now + 1, now + 3000, null, { position: prior, interrupted: false });
      assert.deepEqual(before.scoreBefore(second, now + 1000), { white: 0, black: 1 });
      assert.deepEqual(before.scoreBefore(second, now + 3000), { white: .5, black: .5 });
    } finally { before.stop(); }
  } finally { archive.stop(); store.close(); }
});

test("background discovery saves eligible ongoing games, refreshes finals, and delays withdrawals", async () => {
  const [first, second, future] = rounds();
  let now = 1000;
  const startsLater = { ...future, scheduledStart: new Date(10_000_000).toISOString() };
  let firstMoves = "1. e4 *", secondMoves = "1. d4 d5 1-0";
  const reads: string[] = [];
  const store = new Store(":memory:");
  // No selected game or replay candidates. Every read here comes from background discovery.
  const archive = new PreviousGame(store, 0, 5000, [], () => now, async game => {
    reads.push(game.id);
    return score(game, game.id === first.id ? firstMoves : secondMoves);
  }, undefined, [startsLater, second, first].map(game => ({ game, identity: game.id })));
  const poll = async (time: number) => {
    now = time;
    archive.tick(now, true);
    await setImmediate();
  };
  const record = (game: CatalogueGame, at: number) => store.archiveAt(game.id, at, 5000);
  try {
    await poll(1000);
    await poll(2000);
    assert.deepEqual(reads, [second.id, first.id]);
    assert.equal(record(first, 6999), undefined);
    assert.deepEqual(record(first, 7000)?.position?.moves, ["e4"]);
    const finishedId = record(second, 7000)!.id;
    // Neither a widened list of rounds nor an unchanged refresh resets the replay or history root.
    await poll(3_601_000);
    assert.equal(record(second, now + 5000)?.id, finishedId);
    firstMoves = "1. e4 e5 1/2-1/2";
    await poll(3_602_000);
    assert.equal(record(first, now + 5000)?.position?.summary.result, "1/2-1/2");
    secondMoves = "1. d4 Nf6 *";
    await poll(7_201_000);
    assert.equal(record(second, now + 4999)?.position?.summary.result, "1-0");
    const corrected = record(second, now + 5000)!.position!;
    assert.equal(corrected.summary.result, null);
    assert.deepEqual(corrected.moves, ["d4", "Nf6"]);
    assert.equal(corrected.revision, 2);
    assert.equal(archive.at(now + 5000), undefined);
    assert.equal(reads.includes(future.id), false);
    archive.updateSchedule([future]);
    await poll(now + 1000);
    assert.equal(reads.at(-1), future.id);
  } finally { archive.stop(); store.close(); }
});
