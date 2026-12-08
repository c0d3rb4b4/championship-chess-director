// Deterministic programme snapshots for comparing layouts. All players, results and analysis are rehearsal data.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { currentCard } from "../src/client/match-cards.ts";
import { Director } from "../src/server/director.ts";
import { demo, replay, variationFrames } from "../src/server/fixtures.ts";
import { createBroadcastServer } from "../src/server/http.ts";
import { matchFacts } from "../src/server/match-recap.ts";
import { Recap } from "../src/server/recap.ts";
import { pulsePalettes } from "../src/shared/themes.ts";

const source = new Director().advanceTo(44_000);
const players = [{ id: "am", name: "Alexandra Morgan", country: "US" }, { id: "sr", name: "Sam Rivera", country: "MX" }];
const rounds = Array.from({ length: 14 }, (_, i) => ({
  id: 'fixture-' + (i + 1), order: i + 1, label: 'Game ' + (i + 1),
  scheduledStart: new Date(Date.UTC(2026, 10, 1 + i, 14)).toISOString(),
  white: players[i % 2], black: players[1 - i % 2],
}));
const game = rounds[8], next = rounds[9];
const summary = { plies: source.game.ply, result: null, lastSan: source.actual.san, fen: source.actual.fen, observedAt: game.scheduledStart };
const position = { actual: source.actual, moves: source.game.moves, startFen: replay([]).fen(), revision: 1,
  summary, opening: demo.opening, elapsed: source.moveTimes };
const archive = new Recap(game.id, position, 0, { roots: [], samples: [], history: [] });
archive.applyHistory(source.history.map(row => ({ ply: row.ply, pawns: row.sesse?.pawns, wdl: row.leela?.percentages })));
const analysis = Object.fromEntries(source.engines.map(engine => [engine.id, {
  line: engine.candidates[0].moves, candidates: engine.candidates, whiteScore: engine.score, pawns: engine.pawns,
  wdl: engine.wdl, progress: { ready: true }, historyVerified: true,
}]));
const local = { candidates: Object.fromEntries(source.engines.flatMap(engine => engine.candidates.map((line, i) =>
  [line.moves[0], { score: ['+0.24', '+0.11', '−0.05'][i], depth: 12 }]))) };
const base = { mode: "REAL", selectionEpoch: 1, sequence: 1, eventName: "World Chess Championship · Rehearsal",
  timeZone: "Europe/London", scheduledGames: 14, game, position, summary, matchScore: { white: 4, black: 4 } };
const live = { ...base, state: "underway", analysis, cues: { nowMs: 2_000, panel: { startMs: 0, endMs: 20_000 } },
  live: { rootKey: source.game.rootKey, clocks: source.clocks, scene: source.scene, panel: "comparison", facts: archive.facts, thinkMs: 32_000 } };
const scenes = new Map();
function addLive(key, panel, fields = {}, outer = {}) {
  scenes.set("live-" + key, { ...live, ...outer, live: { ...live.live, panel, ...fields } });
}
addLive("comparison", "comparison");
addLive("local-evals", "comparison", { localAnalysis: local });
for (const panel of ["time", "history", "numbers"]) addLive(panel, panel);
addLive("move-played", "comparison", { scene: { ...source.scene, kind: "actual-move" } }, { cues: { nowMs: 2_000, moveAtMs: 0 } });
addLive("one-engine", "comparison", {}, { analysis: { leela: analysis.leela } });
addLive("feed-pending", "comparison", {}, { analysis: {} });
for (const [id, engine] of Object.entries(analysis)) {
  const frames = variationFrames(source.game.moves, engine.line);
  addLive(id + "-line", "comparison", { scene: { kind: "spotlight", instance: 'line-' + id,
    title: "Engine variation", source: id, evaluation: '+0.24', frames, frameIndex: Math.min(2, frames.length - 1) },
    localAnalysis: { ...local, variation: frames.map(() => ({ score: "+0.24", depth: 12 })) } });
}
// Final seconds of a long comparison show one engine's full candidate continuations on portrait.
for (const [engine, nowMs] of [["sesse", 14_000], ["leela", 18_000]]) {
  addLive(engine + "-detail", "comparison", { localAnalysis: local }, { cues: { ...live.cues, nowMs } });
}
const onlyMove = { san: analysis.sesse.line[0], alternative: analysis.sesse.candidates[1].moves[0], gap: 19 };
addLive("critical", "comparison", {}, { analysis: Object.fromEntries(Object.entries(analysis).map(([id, a]) => [id, { ...a, onlyMove }])) });

const records = new Map(rounds.slice(0, 9).map((r, i) => [r.id, { result: ["1/2-1/2", "1-0", "0-1"][i % 3], recap: archive,
  analysis: { white: { accuracy: 98 - i * .4, acpl: 14, inaccuracy: 1, mistake: 0, blunder: 0 },
    black: { accuracy: 96 - i * .5, acpl: 22, inaccuracy: 2, mistake: 1, blunder: 0 } } }]));
const match = { ...matchFacts(players, rounds.slice(0, 9), records), scheduledOrders: rounds.map(r => r.order) };
const finishedSummary = { ...summary, result: records.get(game.id).result };
const finished = { ...base, state: "finished", summary: finishedSummary, position: { ...position, summary: finishedSummary },
  matchScore: { white: match.standings[0], black: match.standings[1] },
  recap: { ...archive.at(0), replay: archive.playback.at(26_000), boardScore: "+0.21",
    next: { label: next.label, start: next.scheduledStart, remainingSeconds: 762 } } };
for (let slot = 0; slot < 8; slot++) {
  const matchRecap = { ...match, slot };
  scenes.set("recap-" + currentCard(matchRecap), { ...finished, matchRecap });
}
assert.equal([...scenes.keys()].filter(key => key.startsWith("recap")).length, 8);
scenes.set("waiting-replay", { ...base, game: next, state: "waiting", position: undefined, summary: null, matchRecap: { ...match, slot: 0 },
  matchScore: { white: match.standings[1], black: match.standings[0] },
  waiting: { remainingSeconds: 762, previous: { game, result: finishedSummary.result, replay: { ...finished.recap.replay, boardScore: "+0.21" } } } });

const waiting = scenes.get("waiting-replay");
for (const card of ["time", "evaluation"]) {
  scenes.set("waiting-" + card, { ...waiting, matchRecap: scenes.get("recap-" + card).matchRecap });
}
// Include incomplete provider coverage, full schedule, long player names and the last round's missing countdown.
const incompleteRecords = new Map(records);
for (const r of [rounds[0], rounds[7]]) incompleteRecords.set(r.id, { ...records.get(r.id), analysis: undefined });
const partial = scenes.get("recap-accuracy");
scenes.set("recap-partial", { ...partial, matchRecap: { ...partial.matchRecap,
  ...matchFacts(players, rounds.slice(0, 9), incompleteRecords) } });
scenes.set("recap-final", { ...finished, matchRecap: scenes.get("recap-focus").matchRecap,
  recap: { ...finished.recap, next: undefined, replay: undefined } });

async function checkBounds(page) {
  return page.locator(".programme").evaluate(stage => {
    const rect = node => node.getBoundingClientRect();
    const outside = (element, parent) => element.width && element.height &&
      (element.left < parent.left - 1 || element.right > parent.right + 1 ||
       element.top < parent.top - 1 || element.bottom > parent.bottom + 1);
    const failures = [];
    for (const el of stage.querySelectorAll(".match-card :is(h2,table,.ledger-note,.match-average,.focus-facts,.phone-legend,.stat-chart,.recap-detail), .comparison-panel :is(th,td,.wdl-values,.stat-chart,.engine-absence), .match-strip, .variation-rail li, .analysis-board, .replay-caption")) {
      const bounds = rect(el);
      const card = el.closest(".match-card");
      if (outside(bounds, rect(card ?? stage))) failures.push(el.className || el.textContent);
      if (el.closest(".variation-rail") && stage.parentElement.dataset.orientation === "portrait" &&
          bounds.bottom > rect(stage.querySelector(".match-strip")).top) failures.push("variation behind scoreboard");
      const ticker = stage.querySelector(".critical-ticker:not([hidden])");
      if (ticker && bounds.bottom > rect(ticker).top + 1) failures.push("data behind critical ticker");
    }
    return failures;
  });
}

const [output = "test-results/pulse", paletteFilter, publicDir = "dist/public"] = process.argv.slice(2);
const baseline = publicDir !== "dist/public";
const sizeSamples = new Set(["live-comparison", "live-local-evals", "live-sesse-line", "live-time",
  "recap-accuracy", "recap-evaluation", "recap-time", "recap-partial"]);
const server = createBroadcastServer({ autoSelectGame: false, dbPath: ":memory:", publicDir: resolve(publicDir) });
// Serve the same fixed release over both transports, like a paused director.
let state;
const rehearsal = server.server;
const [serveProgramme] = rehearsal.listeners("request");
rehearsal.removeListener("request", serveProgramme);
rehearsal.on("request", (req, res) => {
  if (req.url === "/api/programme") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(state));
  } else if (req.url === "/api/programme/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("event: snapshot\ndata: " + JSON.stringify(state) + "\n\n");
  } else serveProgramme.call(rehearsal, req, res);
});
await new Promise(ok => rehearsal.listen(0, "127.0.0.1", ok));
const browser = await chromium.launch({ channel: "chromium" });
try {
  const baseURL = 'http://127.0.0.1:' + rehearsal.address().port;
  for (const { id: palette } of pulsePalettes.filter(p => !paletteFilter || p.id === paletteFilter)) {
    const dir = join(output, palette);
    await mkdir(dir, { recursive: true });
    for (const [name, snapshot] of scenes) {
      state = { ...snapshot, theme: "pulse", pulsePalette: palette };
      const page = await browser.newPage();
      try {
        const cdp = await page.context().newCDPSession(page);
        await page.clock.install({ time: new Date("2026-11-09T15:12:00Z") });
        await page.clock.pauseAt(new Date("2026-11-09T15:12:01Z"));
        const sizes = [[1920, 1080], [1080, 1920]];
        if (!baseline && palette === "cobalt-rose" && sizeSamples.has(name)) {
          sizes.push([1280, 720], [320, 569], [360, 640], [390, 693]);
        }
        for (const [width, height] of sizes) {
          await page.setViewportSize({ width, height });
          await page.goto(baseURL + (width > height ? "/programme" : "/programmevertical"));
          await page.locator('[data-state="' + state.state + '"][data-pulse-palette="' + palette + '"]').waitFor();
          await page.clock.runFor(400);
          await page.evaluate(() => document.fonts.ready);
          if (snapshot.live) assert.equal(await page.getByTestId("actual-board").getAttribute("data-fen"), source.actual.fen);
          const failures = await checkBounds(page);
          if (!baseline) assert.deepEqual(failures, [], [palette, name, width].join(" "));
          if (snapshot.matchRecap) assert.equal(await page.locator(".match-card").getAttribute("data-card"), currentCard(snapshot.matchRecap));
          const size = width === 1920 ? "landscape" : width === 1080 ? "portrait" : String(width);
          const { data } = await cdp.send("Page.captureScreenshot", { format: "webp", quality: 86 });
          await writeFile(join(dir, name + "-" + size + ".webp"), Buffer.from(data, "base64"));
        }
      } finally { await page.close(); }
    }
    console.log(palette, scenes.size, "scenes");
  }
} finally {
  await browser.close();
  await server.close();
}
