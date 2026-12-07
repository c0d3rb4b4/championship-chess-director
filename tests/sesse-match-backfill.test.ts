import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chess.js";
import { lichessSummary } from "./support/lichess-summary.js";
import { Broadcast } from "../src/server/broadcast.js";
import { loadCatalogue } from "../src/server/catalogue.js";
import { Store } from "../src/server/store.js";
import type { CatalogueGame } from "../src/shared/catalogue.js";

function scoresheet(game: CatalogueGame, sans: string[], result: string) {
  const board = new Chess(game.startFen);
  const { roundId, chapterId, pgnRound, events } = game.binding!;
  board.header("Event", events[0], "Round", pgnRound, "Result", result,
    "White", game.white.name, "Black", game.black.name, "WhiteFideId", game.white.id, "BlackFideId", game.black.id,
    "GameURL", `https://lichess.org/broadcast/test/round/${roundId}/${chapterId}`);
  sans.forEach(san => board.move(san));
  return board.pgn();
}

function sesseArchive(game: CatalogueGame, sans: string[], cp: number[]) {
  const board = new Chess(game.startFen);
  sans.forEach(san => board.move(san));
  const fen = board.fen();
  const { white, black } = game.binding!.sessePlayers!;
  const pathname = `/history/move${sans.length}-${fen.replaceAll("/", "-").replaceAll(" ", "_")}.json`;
  const score_history = Object.fromEntries(cp.slice(0, -1).map((n, i) => [i, ["cp", n]]));
  return { pathname, body: { position: { fen, history: sans, player_w: white, player_b: black },
    score: ["cp", cp.at(-1)], score_history } };
}

test("a live programme backfills earlier Sesse rounds, serves them offline after restart, and drops superseded accuracy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sesse-match-backfill-"));
  const catalogue = loadCatalogue();
  catalogue.games = catalogue.games.slice(0, 4);
  const [one, two, live, waiting] = catalogue.games;
  const cataloguePath = join(dir, "match.json"), db = join(dir, "match.sqlite");
  await writeFile(cataloguePath, JSON.stringify(catalogue));

  const firstLine = ["e4", "e5"], secondLine = ["d4", "Nf6"];
  const first = sesseArchive(one, firstLine, [0, 400, 400]);
  const second = sesseArchive(two, secondLine, [0, -400, -400]);
  const archiveCalls: string[] = [];
  let firstPgn = scoresheet(one, firstLine, "1/2-1/2");
  let now = Date.parse(live.scheduledStart!) + 60 * 60_000, offline = false;
  const request: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.hostname === "analysis.sesse.net" && url.pathname.startsWith("/history/")) {
      archiveCalls.push(url.pathname);
      const archive = [first, second].find(a => a.pathname === url.pathname);
      if (archive && !offline) return Response.json(archive.body);
    }
    if (offline) return new Response(null, { status: 503 });
    if (url.hostname === "lichess.org" && url.pathname.startsWith("/api/study/")) {
      if (url.pathname.includes(one.binding!.chapterId))
        return lichessSummary(scoresheet(one, firstLine, "1/2-1/2"), one.binding!.chapterId, 100, 100);
      if (url.pathname.includes(two.binding!.chapterId))
        return lichessSummary(scoresheet(two, secondLine, "1-0"), two.binding!.chapterId, 40, 100);
    }
    if (url.hostname === "lichess.org") {
      const game = catalogue.games.find(g => url.pathname === `/api/broadcast/round/${g.binding!.roundId}.pgn`);
      if (game?.id === one.id) return new Response(firstPgn);
      if (game?.id === two.id) return new Response(scoresheet(two, secondLine, "1-0"));
      if (game?.id === live.id) return new Response(scoresheet(live, ["Nf3"], "*"));
      if (game?.id === waiting.id) return new Response(scoresheet(waiting, [], "*"));
    }
    return new Response(null, { status: 404 });
  };
  const open = () => {
    const store = new Store(db);
    const broadcast = new Broadcast(store, { cataloguePath, autoSelectGame: false, request, pollMs: 15_000,
      wallNow: () => now, openSocket() { throw Error("Leela unavailable"); } }, () => {});
    return { broadcast, close() { broadcast.stop(); store.close(); } };
  };
  let host = open();
  const programme = () => {
    const state = host.broadcast.current;
    assert.equal(state.mode, "REAL");
    return state;
  };
  const until = async (check: () => boolean, message: string) => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      now += 1_000;
      host.broadcast.tick();
      if (check()) return;
      await sleep(20);
    }
    assert.fail(message);
  };
  const take = (game: CatalogueGame) => host.broadcast.select(game.id, "select-game", programme().selectionEpoch, game.id);

  try {
    take(live);
    await until(() => programme().state === "underway" && archiveCalls.includes(first.pathname) &&
      archiveCalls.includes(second.pathname), "Historical Sesse requests should run while the selected game is live");
    assert.equal(programme().matchRecap, undefined);

    take(one);
    await until(() => programme().state === "finished" && programme().matchRecap?.latest?.game.id === one.id &&
      programme().matchRecap?.games.find(row => row.order === two.order)?.accuracySource === "lichess",
      "Replaying the first game should retain the second game's Lichess accuracy");
    assert.deepEqual(programme().matchRecap!.games.filter(row => row.result).map(row => row.order), [1, 2]);
    assert.deepEqual(programme().matchScore, { white: 0.5, black: 1.5 });
    assert.deepEqual(programme().recap?.matchScore, programme().matchScore);

    take(waiting);
    const graded = () => programme().matchRecap?.games.filter(row => row.accuracySource === "lichess");
    await until(() => graded()?.length === 2, "Both completed rounds should have remote accuracy");
    const rows = graded()!;
    assert.deepEqual(rows.map(row => row.analysed), [[1, 1], [1, 1]]);
    assert.deepEqual(rows[0].accuracy, [100, 100]);
    // Players switch colours. Only White in game two lost winning chances.
    assert.equal(rows[1].accuracy[0], 100);
    assert(rows[1].accuracy[1]! < 50);
    const overall = programme().matchRecap!.overallAccuracy;
    assert.equal(overall[0], 100);
    assert(overall[1]! > rows[1].accuracy[1]! && overall[1]! < 100);

    host.close();
    offline = true;
    archiveCalls.length = 0;
    host = open();
    await until(() => graded()?.length === 2, "A fresh server should serve SQLite's recap with both providers offline");
    assert.deepEqual(graded(), rows);
    assert.deepEqual(programme().matchRecap!.overallAccuracy, overall);
    assert(!archiveCalls.includes(first.pathname) && !archiveCalls.includes(second.pathname),
      "Fully graded rounds should not issue repeat Sesse requests");

    // The corrected line has no matching Sesse archive. A changed result alone would leave these same move scores valid.
    firstPgn = scoresheet(one, ["c4", "c5", "Nc3"], "0-1");
    offline = false;
    now += 24 * 60 * 60_000;
    await until(() => programme().matchRecap?.games[0].result === "0-1", "Archive discovery should receive the PGN amendment");
    const replaced = programme().matchRecap!.games[0];
    assert.deepEqual(replaced.accuracy, [null, null]);
    assert.deepEqual(replaced.analysed, [0, 0]);
    assert.deepEqual(programme().matchRecap!.overallAccuracy, rows[1].accuracy);
  } finally {
    host.close();
    await rm(dir, { recursive: true, force: true });
  }
});
