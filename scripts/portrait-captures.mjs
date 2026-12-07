import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { Director } from "../src/server/director.ts";
import { boardFrame, demo, replay } from "../src/server/fixtures.ts";
import { currentCard } from "../src/client/match-cards.ts";
import { matchFacts } from "../src/server/match-recap.ts";
import { Recap } from "../src/server/recap.ts";
import { createBroadcastServer } from "../src/server/http.ts";


const getDemo = time => new Director().advanceTo(time);
const live = getDemo(6000);
const history = getDemo(156000);
const archiveGame = {
  id: "fixture-1", order: 1, label: "Game 1", scheduledStart: "2026-11-28T14:00:00Z",
  white: {id: "1", name: demo.white, country: demo.whiteCountry},
  black: {id: "2", name: demo.black, country: demo.blackCountry},
};
const nextGame = {
  ...archiveGame, id: "fixture-2", order: 2, label: "Game 2", scheduledStart: "2026-11-29T14:00:00Z",
  white: archiveGame.black, black: archiveGame.white,
};
const summary = {
  plies: history.game.ply, result: "1/2-1/2", lastSan: history.actual.san,
  fen: history.actual.fen, observedAt: "2026-11-28T17:22:00Z",
};
const position = {
  actual: history.actual, moves: history.game.moves, startFen: replay([]).fen(),
  revision: 1, summary, opening: demo.opening, elapsed: history.moveTimes,
};
const journal = {roots: [], samples: [], history: []};
const archive = new Recap(archiveGame.id, position, 0, journal);
archive.applyHistory(history.history.map(row => ({
  ply: row.ply, pawns: row.sesse?.pawns, wdl: row.leela?.percentages,
})));
const finished = {
  mode: "REAL", sequence: 1, selectionEpoch: 1, eventName: demo.event, timeZone: "Europe/London",
  state: "finished", game: archiveGame, position, summary,
};
function match(round, slot) {
  const result = summary.result;
  const rounds = new Map([[archiveGame.id, { game: archiveGame, result, recap: round }]]);
  return { ...matchFacts([archiveGame.white, archiveGame.black], [archiveGame], rounds), slot };
}
function recap(card, replayMs, analysis = archive) {
  const matchRecap = match(analysis, 0);
  // Slot availability depends on the verified clocks and evaluations in this fixture.
  while (currentCard(matchRecap) !== card && matchRecap.slot < 7) matchRecap.slot++;
  assert.equal(currentCard(matchRecap), card);
  return {
    ...finished, matchRecap, matchScore: {white: .5, black: .5},
    recap: {
      ...analysis.at(0), boardScore: "+0.15",
      replay: replayMs === undefined ? undefined : analysis.playback.at(replayMs),
      next: {label: nextGame.label, start: nextGame.scheduledStart, remainingSeconds: 762},
    },
  };
}
const waiting = {
  ...finished, matchRecap: match(archive, 0), matchScore: {white: .5, black: .5}, state: "waiting", game: nextGame, position: undefined, summary: null,
  waiting: { remainingSeconds: 762, previous: {
    game: archiveGame, result: summary.result, replay: {...archive.playback.at(26_000), boardScore: "+0.21"},
  }},
};
const ongoing = {...summary, result: null};
const liveHistory = {
  ...finished, state: "underway", summary: ongoing, position: {...position, summary: ongoing},
  cues: history.cues,
  live: {rootKey: history.game.rootKey, clocks: history.clocks, scene: history.scene,
    panel: "history", facts: archive.facts, thinkMs: history.thinkMs},
  analysis: Object.fromEntries(history.engines.map(engine => [engine.id, {
    line: engine.candidates[0]?.moves ?? [], candidates: engine.candidates,
    whiteScore: engine.score, pawns: engine.pawns, wdl: engine.wdl, progress: {ready: true},
  }])),
};
const sparse = structuredClone(liveHistory);
sparse.game.white.name = "Alexandra Kosteniuk";
sparse.game.black.name = "Maxime Vachier-Lagrave";
sparse.live.panel = "comparison";
delete sparse.analysis.leela;

// Generate the same legal 152-ply score on every capture. Historical estimates
// are intentionally synthetic, with a singleton, internal gaps, mate and overflow.
const longBoard = replay([]);
let seed = 731;
for (let ply = 1; ply <= 152; ply++) {
  const moves = longBoard.moves();
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  longBoard.move(moves[seed % moves.length]);
}
const longFrame = boardFrame(longBoard);
const longSummary = {...summary, plies: 152, fen: longFrame.fen, lastSan: longFrame.san};
const longPosition = {...position, moves: longBoard.history(), actual: longFrame, summary: longSummary, elapsed: []};
const longArchive = new Recap(archiveGame.id, longPosition, 0, journal);
longArchive.applyHistory(longArchive.facts.samples.map((_, ply) => ({
  ply, pawns: ply === 152 ? -7.45 : ply <= 4 || ply === 76 || ply > 100 ? Math.sin(ply / 10) * .45 : undefined,
  mate: ply === 94 ? 3 : undefined,
  wdl: ply < 152 && ply % 17 !== 0 ? (ply === 112 ? [80,10,10] : [32,34,34]) : undefined,
})));
const scenes = {
  live, sparse, spotlight: getDemo(demo.spotlightAtMs + 4000), time: getDemo(20000),
  history, numbers: getDemo(60000), waiting, result: recap("results"),
  "live-history": liveHistory, "recap-evaluation": recap("evaluation", 14_000),
  "recap-replay": recap("results", 14_000), "recap-numbers": recap("numbers", 14_000),
  "recap-time": recap("time", 14_000),
  "long-history": {...recap("evaluation", 20_000, longArchive), position: longPosition, summary: longSummary},
};
const output = resolve(process.argv[2] ?? "test-results/provider-screenshots/phone");
await mkdir(output, { recursive: true });
const server = createBroadcastServer({ dbPath: ":memory:", publicDir: resolve(process.argv[3] ?? "dist/public") });
await new Promise(ok => server.server.listen(0, "127.0.0.1", ok));
const browser = await chromium.launch({channel: "chromium"});
const manifest = { sources: { portrait: [[1080,1920],[720,1280]], landscape: [1280,720], phone: "Lanczos from 720x1280" }, scenes: {} };
try {
  for (const [name, snapshot] of Object.entries(scenes)) {
    const page = await browser.newPage({ reducedMotion: "reduce", deviceScaleFactor: 1 });
    await page.addInitScript({ content: `window.EventSource = class extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new MessageEvent("snapshot",
        {data: ${JSON.stringify(JSON.stringify(snapshot))}}))); } close() {}
    };` });
    await page.route("**/api/programme", route => route.fulfill({json: snapshot}));
    for (const [width, height] of [[1080, 1920], [720, 1280], [1280, 720]]) {
      await page.setViewportSize({width, height});
      await page.goto(`http://127.0.0.1:${server.server.address().port}/${width === 1080 ? "programmevertical" : "programme"}`);
      const selector = snapshot.scene ?? snapshot.live?.scene;
      await page.locator(selector ? `[data-instance="${selector.instance}"]` :
        `[data-state="${snapshot.state}"][data-game-id="${snapshot.game.id}"]`).waitFor();
      await page.locator(".connection-banner").waitFor({state:"hidden"});
      await page.evaluate(() => document.fonts.ready);
      if (snapshot.matchRecap && !process.argv[3]) {
        const card = page.locator(".match-card");
        assert.equal(await card.getAttribute("data-card"), currentCard(snapshot.matchRecap));
        const clipped = await card.evaluate(panel => {
          const bounds = panel.getBoundingClientRect();
          const content = panel.querySelectorAll("h2, table, .stat-chart, .focus-facts, .recap-detail, .match-average, .ledger-note, .axis-label");
          return [...content].filter(node => {
            const rect = node.getBoundingClientRect();
            return rect.height && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 ||
              rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
          }).map(node => `${node.className || node.tagName} ${Math.ceil(node.getBoundingClientRect().bottom - bounds.bottom)}px past bottom`);
        });
        assert.deepEqual(clipped, [], `${name} at ${width}×${height}: content left the card: ${clipped.join(", ")}`);
      }
      if (name === "long-history" && width === 720 && !process.argv[3]) {
        const charts = page.locator(".phone-chart");
        assert.equal(await charts.count(), 2);
        assert.equal(await charts.first().locator("circle").count(), 1);
        assert.equal(await charts.first().locator("[data-mate]").getAttribute("data-mate"), "3");
        assert.equal(await charts.first().locator("[data-offscale]").getAttribute("data-offscale"), "-7.45");
        const paths = await charts.locator("g > path[stroke]").evaluateAll(nodes => nodes.map(n => n.getAttribute("d")));
        assert.equal(paths[0].match(/M/g).length, 3);
        // The final score is clipped to the -1 boundary. The preceding WDL
        // observations retain the 80% spike and their independent final ply.
        assert.ok(paths[0].endsWith("L962 164 "));
        for (const [j, path] of paths.slice(1).entries()) {
          const x = 94 + 868 * 112 / 152;
          const y = 164 - 136 * [80,10,10][j] / 100;
          assert.ok(path.includes(`L${x} ${y} `));
          assert.equal(await charts.last().locator("g").nth(j).getAttribute("data-last-index"), "151");
        }
      }
      const file = resolve(output, `${name}-${width}.jpg`);
      await page.screenshot({path: file, animations:"disabled", quality:92});
      if (width === 720) for (const phone of [320,360,390]) {
        execFileSync("ffmpeg", ["-loglevel","error","-y","-i",file,"-vf",`scale=${phone}:${Math.round(phone*16/9)}:flags=lanczos`,"-q:v","2","-threads","1",resolve(output,`${name}-${phone}.jpg`)]);
      }
    }
    manifest.scenes[name] = { game: snapshot.game.id, scene: snapshot.matchRecap ? currentCard(snapshot.matchRecap) : snapshot.live?.panel ?? snapshot.recap?.page ?? (snapshot.scene?.kind === "thinking" ? snapshot.panel : snapshot.scene?.kind) ?? snapshot.state,
      ply: snapshot.game.ply ?? snapshot.summary?.plies, frame: snapshot.scene?.frameIndex ?? snapshot.recap?.replay?.ply ?? snapshot.waiting?.previous?.replay?.ply,
      fen: snapshot.actual?.fen ?? snapshot.recap?.replay?.frame.fen ?? snapshot.waiting?.previous?.replay?.frame.fen ?? snapshot.position?.actual.fen,
      clocks: snapshot.clocks ?? snapshot.live?.clocks, theme: snapshot.theme ?? "classic" };
    await page.close();
  }
  await writeFile(resolve(output,"fixtures.json"), JSON.stringify(manifest,null,2)+"\n");
} finally { await browser.close(); await server.close(); }
