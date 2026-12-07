// Replay a real tournament export through the director and capture what viewers see.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { loadCatalogue } from "../src/server/catalogue.ts";
import { decodeBoundGame, fetchPublishedAnalysis, gamePosition } from "../src/server/game-summary.ts";
import { createBroadcastServer } from "../src/server/http.ts";

const [pgnFile, asOf, outputDir = "docs/evidence/match-recap", sesseCache, lichessCache] = process.argv.slice(2);
if (!pgnFile || !Number.isFinite(Date.parse(asOf))) {
  throw Error("Supply a Lichess tournament PGN file and its capture time in ISO format, then optionally an output directory and Sesse and Lichess response-cache directories.");
}
const pgn = await readFile(pgnFile, "utf8");
const catalogue = loadCatalogue();
const completed = [];
let next;
for (const game of catalogue.games) {
  if (!decodeBoundGame(game, pgn).result) {
    next = game;
    break;
  }
  completed.push(game);
}
const last = completed.at(-1);
assert(last && next && completed.length === last.order && Date.parse(next.scheduledStart) > Date.parse(asOf),
  "Use a capture of consecutive completed games taken before the next round starts.");
let now = Date.parse(asOf);

// Use exactly the same upstream responses for our independent coverage check and the server's
// own download, verification and SQLite journal. Historical 404s are meaningful evidence too.
const responses = new Map();
async function readCached(file) {
  try { return await readFile(join(sesseCache, file), "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function archiveResponse(url, init) {
  const file = basename(url.pathname);
  if (sesseCache) {
    const body = await readCached(file);
    if (body !== undefined) return { body, status: 200 };
    if (await readCached(file.replace(/\.json$/, ".404")) !== undefined) return { status: 404 };
  }
  const response = await fetch(url, init);
  return { body: await response.text(), status: response.status, headers: response.headers };
}
async function request(input, init) {
  const url = new URL(String(input));
  if (url.origin === "https://lichess.org" && url.pathname.startsWith("/api/study/")) {
    if (!lichessCache) return fetch(url, init);
    const game = completed.find(game => basename(url.pathname, ".pgn") === game.binding.chapterId);
    if (!game) return new Response(null, { status: 404 });
    const body = await readFile(join(lichessCache, game.id + ".pgn"), "utf8");
    const raw = await readFile(join(lichessCache, game.id + ".headers"), "utf8");
    const analysis = /^x-lichess-analysis: (.+)$/im.exec(raw)?.[1].trim();
    return new Response(body, { headers: analysis ? { "x-lichess-analysis": analysis } : {} });
  }
  if (url.origin === "https://lichess.org" && /^\/api\/broadcast\/round\/\w+\.pgn$/.test(url.pathname)) return new Response(pgn);
  if (url.origin !== "https://analysis.sesse.net" || !url.pathname.startsWith("/history/")) return new Response(null, { status: 404 });
  const key = url.href;
  if (!responses.has(key)) responses.set(key, archiveResponse(url, init));
  try {
    const { body, status, headers } = await responses.get(key);
    if (![200, 404, 410].includes(status)) responses.delete(key);
    return new Response(body, { status, headers });
  } catch (error) {
    responses.delete(key);
    throw error;
  }
}

const expected = new Map();
const playerIds = [catalogue.games[0].white.id, catalogue.games[0].black.id];
for (const game of completed) {
  const decoded = decodeBoundGame(game, pgn);
  const position = gamePosition(game, decoded, now);
  const summary = await fetchPublishedAnalysis(game, position, AbortSignal.timeout(15_000), request);
  assert(summary, `${game.label} has no verified Lichess summary`);
  const sides = playerIds.map(id => id === game.white.id ? "white" : "black");
  expected.set(game.order, { accuracy: sides.map(side => summary[side].accuracy),
    analysed: sides.map(side => side === "white" ? Math.ceil(decoded.moves.length / 2) : Math.floor(decoded.moves.length / 2)) });

}
const database = await mkdtemp(join(tmpdir(), "chess-recap-capture-"));
const server = createBroadcastServer({
  autoSelectGame: false, dbPath: join(database, "programme.sqlite"), publicDir: resolve("dist/public"), wallNow: () => now, request,
  openSocket() { throw Error("The accuracy capture uses the Lichess summaries."); },
});

let browser;
try {
  await mkdir(outputDir, { recursive: true });
  await new Promise(resolveListen => server.server.listen(0, "127.0.0.1", resolveListen));
  const base = `http://127.0.0.1:${server.server.address().port}`;
  const snapshot = async () => (await fetch(base + "/api/programme")).json();
  async function select(game) {
    const { selectionEpoch } = await snapshot();
    const response = await fetch(base + "/api/operator/command", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "select-game", gameId: game.id, selectionEpoch, id: crypto.randomUUID() }) });
    assert.equal(response.status, 200, await response.text());
  }
  async function advance(delta) {
    now += delta;
    server.tick();
    await sleep(100);
    return snapshot();
  }
  browser = await chromium.launch({ channel: "chromium" });
  const pages = [];
  for (const [width, height] of [[1920, 1080], [1280, 720], [360, 640]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    await page.goto(base + (width < height ? "/programmevertical" : "/programme"));
    pages.push(page);
  }
  const [hd, sd, phone] = pages;
  async function capture(page, name) {
    await page.screenshot({ path: join(outputDir, name + ".jpg"), quality: 88, animations: "disabled" });
    console.log(name, new Date(now).toISOString());
  }

  function matchesArchive(game) {
    const wanted = expected.get(game.order);
    if (!wanted || !game.result || game.moves.includes(0)) return false;
    return game.accuracy.every((accuracy, side) => {
      if (game.analysed[side] !== wanted.analysed[side]) return false;
      const reference = wanted.accuracy[side];
      return reference === null ? accuracy === null :
        game.accuracySource === "lichess" && accuracy !== null && Math.abs(accuracy - reference) < 1e-7;
    });
  }

  async function waitForLedger() {
    const end = Date.now() + 600_000;
    let match, lastUpdate = 0;
    while (Date.now() < end) {
      match = (await advance(250)).matchRecap;
      if (match?.games.length === completed.length && match.games.every(matchesArchive)) return match;
      if (Date.now() - lastUpdate > 30_000) {
        console.error("Graded moves by game", match?.games.map(game => game.analysed.join("/")).join(" "));
        lastUpdate = Date.now();
      }
    }
    throw Error("Archive verification timed out: " + JSON.stringify(match?.games));
  }
  async function selectCard(id) {
    for (let i = 0; i < 9; i++) {
      if (await hd.locator(".match-card").getAttribute("data-card") === id) break;
      await advance(12_000);
    }
    await Promise.all(pages.map(page => page.locator(`.match-card[data-card="${id}"]`).waitFor()));
  }

  await select(next);
  const match = await waitForLedger();
  console.log(JSON.stringify({ players: match.players, games: match.games, overall: match.overallAccuracy, longest: match.longestThinks }));
  await selectCard("results");
  await capture(hd, "scorecard-1920");
  await selectCard("accuracy");
  await capture(sd, "accuracy-1280");
  await capture(phone, "accuracy-360");
  await selectCard("match-analysis");
  await capture(phone, "match-analysis-360");
  await selectCard("thinks");
  await capture(hd, "longest-thinks-1920");

  await select(last);
  await waitForLedger();
  await phone.locator('[data-state="finished"]').waitFor();
  await selectCard("results");
  await capture(phone, "finished-360");
} finally {
  await browser?.close();
  await server.close();
  await rm(database, { recursive: true, force: true });
}
