import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lichessSummary } from "../support/lichess-summary.js";
import { Chess } from "chess.js";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { createBroadcastServer } from "../../src/server/http.js";
import type { CatalogueGame } from "../../src/shared/catalogue.js";
import type { RealProgramme } from "../../src/shared/types.js";

// Composed PGNs and results for a ten-round rehearsal. No external provider is contacted.
const results = ["1/2-1/2", "1-0", "1/2-1/2", "0-1", "1-0", "1/2-1/2", "0-1", "1/2-1/2", "0-1"];
const openings = [
  { name: "Ruy Lopez, Morphy Defence", moves: ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7"] },
  { name: "Sicilian Defence, Najdorf Variation", moves: ["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6"] },
  { name: "Queen’s Gambit Declined", moves: ["d4", "d5", "c4", "e6", "Nc3", "Nf6", "Bg5", "Be7", "e3", "O-O"] },
];
// Give each archived game a distinct final position, as required by Sesse's FEN-keyed archive.
function rehearsalMoves(order: number) {
  const line = openings[order % openings.length].moves;
  const board = new Chess();
  for (const san of line) board.move(san);
  return [...line, board.moves()[Math.floor(order / openings.length)]];
}

function pgn(game: CatalogueGame, plies: number, result: string) {
  const binding = game.binding!;
  const opening = openings[game.order % openings.length];
  const headers = { Event: binding.events[0], Round: binding.pgnRound, White: game.white.name, Black: game.black.name,
    WhiteFideId: game.white.id, BlackFideId: game.black.id, Opening: opening.name,
    GameURL: `https://lichess.org/broadcast/rehearsal/round/${binding.roundId}/${binding.chapterId}`, Result: result };
  const line = rehearsalMoves(game.order).slice(0, plies).map((san, i) => {
    const minutes = i === 8 ? game.order + 12 : i % 4;
    return `${i % 2 ? "" : `${i / 2 + 1}. `}${san} {[%emt 0:${String(minutes).padStart(2,"0")}:${String(i + 10).padStart(2,"0")}]}`;
  });
  return Object.entries(headers).map(([tag, value]) => `[${tag} "${value}"]`).join("\n") + `\n\n${line.join(" ")} ${result}`;
}

async function inFrame(element: Locator) {
  await expect(element).toBeInViewport({ ratio: .999 });
  return (await element.boundingBox())!;
}

async function checkLayout(page: Page) {
  const replay = await inFrame(page.getByTestId("replay-board"));
  const card = await inFrame(page.locator(".match-card"));
  const countdown = await inFrame(page.getByRole("timer"));
  await inFrame(page.locator(".match-standing"));
  expect(replay.width).toBeCloseTo(replay.height, 0);
  const { width, height } = page.viewportSize()!;
  if (width > height) {
    expect(replay.width).toBeGreaterThan(width * .3);
    expect(replay.x + replay.width).toBeLessThanOrEqual(card.x + 1);
  } else {
    expect(replay.width).toBeGreaterThan(width * .5);
    expect(replay.y + replay.height).toBeLessThanOrEqual(card.y + 1);
  }
  expect(countdown.y + countdown.height <= card.y + 1 || card.y + card.height <= countdown.y + 1 ||
    countdown.x + countdown.width <= card.x + 1 || card.x + card.width <= countdown.x + 1).toBeTruthy();
  const clipped = await page.locator(".match-card").evaluate(container => {
    const bounds = container.getBoundingClientRect();
    return [...container.querySelectorAll("h2, th, td")].filter(el => {
      const r = el.getBoundingClientRect();
      return r.x < bounds.x - 1 || r.y < bounds.y - 1 || r.right > bounds.right + 1 || r.bottom > bounds.bottom + 1;
    }).map(el => el.textContent);
  });
  expect(clipped, "all rendered cells fit inside the card").toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
}

test("the recap rotates match-wide results, accuracy and longest thinks alongside replay and countdown", { tag: "@review-captures" },
  async ({ browser }) => {
  test.setTimeout(90_000);
  const temp = await mkdtemp(join(tmpdir(), "match-recap-"));
  const catalogue = loadCatalogue();
  catalogue.eventName = "World Championship · Rehearsal";
  for (const game of catalogue.games) if (game.binding) game.binding.elapsedTime = "pgn-emt";
  const selected = catalogue.games[9];
  const archives = new Map<string, object>();
  for (const game of catalogue.games.slice(0, selected.order)) {
    const history = rehearsalMoves(game.order);
    const board = new Chess();
    for (const san of history) board.move(san);
    const fen = board.fen();
    const filename = `/history/move${history.length}-${fen.replaceAll("/", "-").replaceAll(" ", "_")}.json`;
    const names = game.binding!.sessePlayers!;
    const score_history = Object.fromEntries(history.map((_, ply) => [ply, ["cp", (ply % 3 - 1) * game.order * 5]]));
    archives.set(filename, {position: {history, fen, player_w: names.white, player_b: names.black}, score_history, score: ["cp", 0]});
  }
  const cataloguePath = join(temp, "catalogue.json");
  await writeFile(cataloguePath, JSON.stringify(catalogue));
  let selectedPlies = 0, selectedResult = "*";
  let now = Date.parse(selected.scheduledStart!) - 90 * 60_000;
  const app = createBroadcastServer({ autoSelectGame: false, dbPath: join(temp,"match.db"), publicDir: resolve("dist/public"),
    cataloguePath, wallNow: () => now, pollMs: 2000,
    async request(input) {
      const url = new URL(String(input));
      if (url.hostname === "analysis.sesse.net") {
        const archive = archives.get(url.pathname);
        return archive ? Response.json(archive) : new Response(null, {status: 404});
      }
      const game = catalogue.games.find(g => url.pathname === `/api/broadcast/round/${g.binding?.roundId}.pgn` ||
        url.pathname === `/api/study/${g.binding?.roundId}/${g.binding?.chapterId}.pgn`);
      if (!game || game.order > selected.order) return new Response(null, { status: 404 });
      const current = game.id === selected.id;
      const scoresheet = pgn(game, current ? selectedPlies : Infinity, current ? selectedResult : results[game.order - 1]);
      return url.pathname.startsWith("/api/study/") ? lichessSummary(scoresheet, game.binding!.chapterId, 90 + game.order, 100 - game.order) : new Response(scoresheet);
    }, openSocket() { throw Error("No engine feed in fixture"); } });
  const context = await browser.newContext({ reducedMotion: "reduce" });
  try {
    await new Promise<void>(ready => app.server.listen(0, "127.0.0.1", ready));
    const address = app.server.address();
    if (!address || typeof address === "string") throw Error("Missing HTTP listener");
    const base = `http://127.0.0.1:${address.port}`;
    const command = async (data: object) => {
      const response = await fetch(base + "/api/operator/command", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...data, id: crypto.randomUUID() }) });
      expect(response.status).toBe(200);
    };
    await command({ command: "select-game", gameId: selected.id, selectionEpoch: 0 });
    const views = await Promise.all([[1920,1080], [1280,720], [360,640]].map(async ([width,height]) => {
      const page = await context.newPage();
      await page.setViewportSize({ width, height });
      await page.goto(base + (width < height ? "/programmevertical" : "/programme"));
      return page;
    }));
    const [hd, sd, phone] = views;
    const snapshot = async (): Promise<RealProgramme> => (await fetch(base + "/api/programme")).json();
    const tick = (delta: number) => { now += delta; app.tick(); };
    await expect.poll(async () => {
      tick(1000);
      return (await snapshot()).matchRecap?.games.filter(g => g.result).length;
    }, { timeout: 35_000 }).toBe(results.length);
    await expect.poll(async () => {
      tick(1000);
      return (await snapshot()).matchRecap?.games.every(game => game.accuracySource === "lichess" && game.analysed.every((n, i) => n > 0 && n === game.moves[i]));
    }, { timeout: 25_000 }).toBe(true);

    const display = async (id: string) => {
      for (let step = 0; step < 24; step++) {
        if (await hd.locator(".match-card").getAttribute("data-card") === id) break;
        const oldSlot = (await snapshot()).matchRecap!.slot;
        tick(12_000);
        await expect.poll(async () => (await snapshot()).matchRecap!.slot).toBeGreaterThan(oldSlot);
        await expect(hd.getByRole("timer")).toHaveText(new RegExp(String((await snapshot()).waiting!.remainingSeconds! % 60).padStart(2, "0") + "$"));
      }
      for (const page of views) await expect(page.locator(".match-card")).toHaveAttribute("data-card", id);
    };
    const evidence = "test-results/provider-screenshots/match-recap";
    const capture = (page: Page, label: string) => page.screenshot({ path: `${evidence}/${label}-${page.viewportSize()!.width}.jpg`, quality: 88, animations: "disabled" });
    await display("results");
    for (const page of views) {
      await expect(page.getByTestId("programme")).toHaveAttribute("data-replay-game", "game-9");
      await expect(page.locator(".match-card")).toContainText("½");
      await expect(page.locator(".match-standing")).toContainText("Gukesh");
      await expect(page.locator(".match-standing")).toContainText("Sindarov");
      await expect(page.locator(".match-standing strong")).toHaveText("4–5");
      await checkLayout(page);
    }
    const ledger = hd.locator(".game-ledger tr").filter({ has: hd.getByRole("rowheader", { name: "Sindarov" }) });
    expect(await ledger.locator(".point").allTextContents()).toEqual(["½", "0", "½", "1", "1", "½", "0", "½", "0"]);
    await expect(phone.locator(".recap-event")).toBeHidden();
    await expect(phone.locator(".match-standing small")).toBeHidden();
    await expect(phone.locator(".match-standing .short-name").first()).toHaveText("Sindarov");
    await expect(hd.locator(".recap-event")).toBeVisible();
    await expect(hd.getByRole("columnheader", { name: "14", exact: true })).toBeVisible();
    await expect(ledger.last().getByRole("cell").last()).toHaveText("—");
    await capture(hd, "scorecard");
    const previousFrame = await hd.getByTestId("replay-board").getAttribute("data-fen");
    await display("time");
    for (const page of views) {
      await expect(page.locator(".think-table tbody tr")).toHaveCount(5);
      await checkLayout(page);
    }
    await capture(hd, "time");
    await display("accuracy");
    await expect(hd.getByRole("columnheader", { name: "14", exact: true })).toBeVisible();
    await expect(hd.locator(".accuracy-ledger").last().locator("tbody tr").first().getByRole("cell").last()).toHaveText("—");
    await expect(hd.getByTestId("replay-board")).not.toHaveAttribute("data-fen", previousFrame!);
    for (const page of views) {
      await expect(page.locator(".match-average")).toContainText("Overall");
      await expect(page.locator(".match-average b")).toHaveText((await snapshot()).matchRecap!.overallAccuracy.map(value => value!.toFixed(1) + "%"));
      await expect(page.locator(".accuracy-ledger tbody td[title]")).toHaveCount(results.length * 2);
      const gaps = await page.locator(".accuracy-ledger tbody tr").evaluateAll(rows => rows.flatMap(row => {
        const ranges = [...row.querySelectorAll("td[title]")].map(cell => {
          const text = document.createRange();
          text.selectNodeContents(cell);
          return text.getBoundingClientRect();
        });
        return ranges.slice(1).map((rect, i) => rect.left - ranges[i].right);
      }));
      expect(Math.min(...gaps), "adjacent accuracy values must read as separate columns").toBeGreaterThanOrEqual(2);
      await checkLayout(page);
    }
    await capture(sd, "accuracy");
    await capture(phone, "accuracy");
    await display("thinks");
    expect((await snapshot()).matchRecap!.longestThinks.map(move => move.gameOrder)).toEqual([9,8,7,6,5]);
    for (const page of views) {
      await expect(page.locator(".match-thinks tbody tr")).toHaveCount(5);
      await expect(page.locator(".match-thinks tbody tr").first()).toContainText(/9\s*Sindarov\s*5.O-O\s*00:21:18/);
      await checkLayout(page);
    }
    await capture(hd, "longest-thinks");
    await display("focus");
    await expect(hd.locator(".match-card")).toContainText("Ruy Lopez");
    selectedPlies = 1;
    tick(16_000);
    const board = new Chess();
    board.move("e4");
    for (const page of views) {
      await expect(page.getByTestId("actual-board")).toHaveAttribute("data-fen", board.fen());
      await expect(page.locator(".match-card, .match-countdown")).toHaveCount(0);
    }
    selectedPlies = rehearsalMoves(selected.order).length;
    selectedResult = "1/2-1/2";
    tick(16_000);
    await expect(hd.getByTestId("programme")).toHaveAttribute("data-state", "finished");
    tick(8_000);
    expect((await snapshot()).matchRecap!.games.map(g => g.result)).toEqual([...results, "1/2-1/2"]);
    for (const page of views) {
      await expect(page.getByTestId("programme")).toHaveAttribute("data-replay-game", selected.id);
      await expect(page.locator(".match-countdown")).toContainText("Game 11");
      await checkLayout(page);
    }
    await capture(phone, "finished");
  } finally {
    await context.close();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  }
});
