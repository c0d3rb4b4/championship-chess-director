import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Broadcast } from "../src/server/broadcast.js";
import { loadCatalogue } from "../src/server/catalogue.js";
import { fetchStartupRounds, startupGame, type StartupRound } from "../src/server/startup-selection.js";
import { Store } from "../src/server/store.js";

const catalogue = loadCatalogue();
const games = catalogue.games;
const now = Date.parse("2026-11-28T14:00:00Z");
const hour = 60 * 60 * 1000;
const round = (order: number, state: Partial<StartupRound> = {}): StartupRound => ({
  id: games[order - 1].binding!.roundId, ...state,
});
const unstarted = () => games.filter(game => game.binding).map(game => ({ id: game.binding!.roundId }));

for (const scenario of [
  { name: "a live game takes priority over a recent result", rounds: [round(3, { finishedAt: now - 1000 }), round(4, { ongoing: true })], expected: 4 },
  { name: "a live game is selected even before its scheduled start", rounds: [round(3, { finishedAt: now - 1000 }), round(5, { ongoing: true })], expected: 5 },
  { name: "a result less than an hour old keeps its game", rounds: [round(3, { finishedAt: now - hour + 1 })], expected: 3 },
  { name: "a result exactly an hour old keeps its game", rounds: [round(3, { finishedAt: now - hour })], expected: 3 },
  { name: "a result more than an hour old selects the next game", rounds: [round(3, { finishedAt: now - hour - 1 })], expected: 4 },
  { name: "no started games selects the first even when the schedule has passed", rounds: unstarted(), expected: 1 },
  { name: "all completed games selects the last", rounds: games.map(game => round(game.order, { finishedAt: now - 2 * hour })), expected: games.length },
  { name: "a recently completed last game stays selected", rounds: games.map(game => round(game.order, { finishedAt: now - 1000 })), expected: games.length },
  { name: "a reported result wins over a stale ongoing flag", rounds: [round(3, { ongoing: true, finishedAt: now - 2 * hour })], expected: 4 },
]) {
  test(`startup selection: ${scenario.name}`, () => {
    assert.equal(startupGame([...games].reverse(), scenario.rounds, now).order, scenario.expected);
  });
}

test("schedule fallback selects the first before play and the latest scheduled game afterward", () => {
  assert.equal(startupGame(games, undefined, 0).id, games[0].id);
  assert.equal(startupGame(games, undefined, now).id, "game-4");
  assert.equal(startupGame(games, undefined, Date.parse("2027-01-01T00:00:00Z")).id, games.at(-1)!.id);
});

function authority(rounds: () => StartupRound[]) {
  const calls: string[] = [];
  const request: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.startsWith("/api/broadcast/-/-/"))
      return Response.json({ round: { id: path.split("/").at(-1) }, tour: { id: "Tour2026" } });
    if (path === "/api/broadcast/Tour2026")
      return Response.json({ tour: { id: "Tour2026" }, rounds: rounds() });
    return new Response("Feed offline", { status: 503 });
  };
  return { request, calls };
}

test("launch takes the current game, defaults to Pulse, and reevaluates a saved choice on restart", async () => {
  const store = new Store(":memory:");
  let states = unstarted();
  Object.assign(states[2], { finishedAt: now - 1000 });
  const upstream = authority(() => states);
  const options = { wallNow: () => now, request: upstream.request };
  let broadcast = new Broadcast(store, options, () => {});
  try {
    await setImmediate();
    assert.equal(broadcast.operator().programme.mode, "REAL");
    assert.equal(broadcast.current.game?.id, "game-3");
    assert.equal(broadcast.current.theme, "pulse");
    const epoch = broadcast.current.selectionEpoch!;
    // A restart within the recap window preserves the same authority session.
    broadcast.stop();
    broadcast = new Broadcast(store, options, () => {});
    await setImmediate();
    assert.equal(broadcast.current.game?.id, "game-3");
    assert.equal(broadcast.current.selectionEpoch, epoch);
    // Once the result is older than an hour, launch advances a saved older selection.
    Object.assign(states[2], { finishedAt: now - hour - 1 });
    broadcast.stop();
    broadcast = new Broadcast(store, options, () => {});
    await setImmediate();
    assert.equal(broadcast.current.game?.id, "game-4");
    assert.ok(broadcast.current.selectionEpoch! > epoch);
    assert.equal(upstream.calls.filter(path => path === "/api/broadcast/Tour2026").length, 3);
    // Changing upstream status during this run does not override operator direction.
    states = unstarted();
    broadcast.tick();
    await setImmediate();
    assert.equal(broadcast.current.game?.id, "game-4");
  } finally { broadcast.stop(); store.close(); }
});

test("manual takes and clearing selection cancel a pending launch decision, even with a late reply", async () => {
  for (const manual of ["game-2", null]) {
    const store = new Store(":memory:");
    let reply!: (response: Response) => void;
    const request: typeof fetch = async input => {
      const path = new URL(String(input)).pathname;
      if (path.startsWith("/api/broadcast/-/-/"))
        return Response.json({ round: { id: path.split("/").at(-1) }, tour: { id: "Tour2026" } });
      if (path === "/api/broadcast/Tour2026") return new Promise<Response>(resolve => { reply = resolve; });
      return new Response("", { status: 503 });
    };
    const broadcast = new Broadcast(store, { wallNow: () => now, request }, () => {});
    try {
      await setImmediate();
      assert(reply);
      broadcast.select("operator", manual ? "select-game" : "clear-selection", broadcast.current.selectionEpoch!, manual ?? undefined);
      const states = unstarted();
      Object.assign(states[3], { ongoing: true });
      reply(Response.json({ tour: { id: "Tour2026" }, rounds: states }));
      await setImmediate();
      assert.equal(store.loadSelection().gameId, manual);
    } finally { broadcast.stop(); store.close(); }
  }
});

test("startup outage uses the schedule for a fresh install and preserves a restored choice", async () => {
  for (const restored of [null, "game-2"]) {
    const store = new Store(":memory:");
    if (restored) store.selectGame("saved", 0, "real", restored);
    const broadcast = new Broadcast(store, {
      wallNow: () => now, request: async () => new Response("", { status: 503 }),
    }, () => {});
    try {
      await setImmediate();
      assert.equal(store.loadSelection().gameId, restored ?? "game-4");
      assert.match(broadcast.operator().diagnostic!, /Automatic game lookup unavailable/);
    } finally { broadcast.stop(); store.close(); }
  }
});

test("startup rejects mismatched tournament data instead of choosing from unrelated round states", async () => {
  await assert.rejects(fetchStartupRounds(games, now, new AbortController().signal, async () =>
    Response.json({ round: { id: "WrongRnd" }, tour: { id: "Tour2026" } })), /binding/);
  const upstream = authority(() => [round(4, { ongoing: true })]);
  await assert.rejects(fetchStartupRounds(games, now, new AbortController().signal, upstream.request), /Missing or invalid/);
});

test("stopping during startup ignores a late response after the database is closed", async () => {
  const store = new Store(":memory:");
  let reply!: (response: Response) => void;
  const broadcast = new Broadcast(store, {
    wallNow: () => now, request: async () => new Promise<Response>(resolve => { reply = resolve; }),
  }, () => {});
  broadcast.stop();
  store.close();
  reply(Response.json({ round: { id: games[3].binding!.roundId }, tour: { id: "Tour2026" } }));
  await setImmediate();
});

test("explicit demo startup does not make a championship lookup", async () => {
  const store = new Store(":memory:");
  const upstream = authority(unstarted);
  const broadcast = new Broadcast(store, { startInDemo: true, request: upstream.request }, () => {});
  try {
    await setImmediate();
    assert.equal(broadcast.current.mode, "DEMO");
    assert.equal(broadcast.current.theme, "pulse");
    assert.deepEqual(upstream.calls, []);
  } finally { broadcast.stop(); store.close(); }
});
