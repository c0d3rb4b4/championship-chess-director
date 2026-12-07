import { lichessSummary } from "../support/lichess-summary.js";
import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Chess } from "chess.js";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { createBroadcastServer } from "../../src/server/http.js";
import type { RealProgramme } from "../../src/shared/types.js";
import { finalResult, sans, score, startFen } from "../finished-game.js";

// Keep the video recorder first so the transition clips use the full 720p viewport.
test.use({ trace: { mode: "retain-on-failure", screenshots: false } });
const directory = "test-results/provider-screenshots";
test("match-day rehearsal from countdown through replay, including cold selection and recovery", { tag: "@review-captures" },
    async ({ browser, playwright, channel }) => {
  test.setTimeout(60_000);
  const temp = await mkdtemp(join(tmpdir(), "finished-recap-"));
  const dbPath = join(temp, "broadcast.sqlite"), cataloguePath = join(temp, "catalogue.json");
  const catalogue = loadCatalogue(), [archive, live] = catalogue.games.slice(2, 4);
  catalogue.eventName = "Club Championship · Test fixture";
  archive.white.name = live.black.name = "Riya Shah";
  archive.black.name = live.white.name = "Morgan Ellis";
  archive.startFen = live.startFen = startFen;
  live.binding!.sessePlayers = { white: live.white.name, black: live.black.name };
  live.binding!.elapsedTime = "pgn-emt";
  delete archive.binding!.sessePlayers;
  live.scheduledStart = "2026-11-29T12:01:00Z";
  await writeFile(cataloguePath, JSON.stringify(catalogue));

  let now = Date.parse("2026-11-29T12:00:00Z");
  let livePly = 0, liveResult = "*", delayMs = 0;
  const start = () => createBroadcastServer({
    autoSelectGame: false,
    dbPath, publicDir: resolve("dist/public"), cataloguePath, delayMs, wallNow: () => now,
    async request(input) {
      const url = new URL(String(input));
      if (url.hostname === "analysis.sesse.net") {
        const history = sans.slice(0, livePly), position = new Chess(startFen);
        history.forEach(san => position.move(san));
        return Response.json({ position: { history, fen: position.fen(), player_w: live.white.name, player_b: live.black.name },
          ...(url.pathname.startsWith("/history/") && { score_history: Object.fromEntries(
            history.map((_, ply) => [ply, ["cp", (ply % 3 - 1) * 25]])) }),
          pv: [position.moves()[0]], score: ["cp", 42], depth: 18 }, { headers: { "x-rglm": "v1" } });
      }
      const current = url.pathname.includes(live.binding!.roundId) || url.pathname.includes(live.binding!.chapterId);
      const game = current ? live : archive;
      const pgn = current ? score(live, livePly, liveResult) : score(archive, sans.length, finalResult, { opening: false });
      return url.pathname.startsWith("/api/study/") ? lichessSummary(pgn, game.binding!.chapterId) : new Response(pgn);
    },
    openSocket() {
      class Socket extends EventTarget {
        frame(body: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(body) })); }
        send() {
          const board = new Chess(startFen);
          const rows = [startFen, ...sans.slice(0, livePly).map(san => board.move(san).after)];
          queueMicrotask(() => this.frame({ positions: rows.map((fen, ply) => ({
            gameId: 7, ply, fen, scoreW: 200 + 10 * ply, scoreD: 630 - 20 * ply, scoreB: 170 + 10 * ply,
          })) }));
        }
        close() {}
      }
      const socket = new Socket();
      if (liveResult !== "*") queueMicrotask(() => socket.frame({ games: [{ gameId: 7,
        feedUrl: `https://lichess.org/broadcast/test/round/${live.binding!.roundId}/${live.binding!.chapterId}`,
        player1: { fideId: live.white.id }, player2: { fideId: live.black.id },
      }] }));
      return socket;
    },
  });
  let app = start();
  const listen = async (port = 0) => {
    await new Promise<void>(ready => app.server.listen(port, "127.0.0.1", ready));
    const address = app.server.address();
    if (!address || typeof address === "string") throw Error("No server address");
    return address.port;
  };
  const port = await listen(), base = `http://127.0.0.1:${port}`;
  const [hdBrowser, sdBrowser] = await Promise.all([
    playwright.chromium.launch({ channel }), playwright.chromium.launch({ channel }),
  ]);
  const [hd, sd, operator, portrait] = await Promise.all([
    hdBrowser.newPage({ viewport: { width: 1920, height: 1080 } }),
    sdBrowser.newPage({ viewport: { width: 1280, height: 720 } }),
    browser.newPage({ viewport: { width: 1920, height: 1080 } }),
    browser.newPage({ viewport: { width: 720, height: 1280 }, reducedMotion: "reduce" }),
  ]);
  const journal = new DatabaseSync(dbPath, { readOnly: true });
  try {
    await Promise.all([hd.goto(base + "/programme"), sd.goto(base + "/programme"), operator.goto(base + "/operator"),
      portrait.goto(base + "/programmevertical")]);
    const view = [hd.getByTestId("programme"), sd.getByTestId("programme"),
      operator.frameLocator("iframe").getByTestId("programme"), portrait.getByTestId("programme")];
    const snapshot = async (): Promise<RealProgramme> => (await fetch(base + "/api/programme")).json();
    const tick = (at: number) => { now = at; app.tick(); };
    const take = async (game: typeof live) => {
      await operator.getByRole("combobox", { name: "Championship game" }).selectOption(game.id);
      await operator.getByRole("button", { name: `Take ${game.label} to programme` }).click();
    };
    const showing = async (gameId: string, card: string, ply?: number) => {
      await Promise.all(view.map(async output => {
        await expect(output).toHaveAttribute("data-game-id", gameId);
        await expect(output.locator(".match-card")).toHaveAttribute("data-card", card);
        if (ply !== undefined) {
          await expect(output).toHaveAttribute("data-replay-game", gameId);
          await expect(output).toHaveAttribute("data-replay-ply", String(ply));
          await expect(output.locator(".board-evaluation i")).toHaveCount(gameId === archive.id ? 0 : 1);
          await expect(output.getByText("REPLAY", { exact: true })).toBeVisible();
        }
      }));
    };
    const capture = async (page: Page, name: string) => {
      await expect(page.getByTestId("programme")).toBeInViewport({ ratio: .999 });
      const layout = await page.locator(".live-sheet").evaluate(sheet => ({
        sheetBottom: sheet.getBoundingClientRect().bottom,
        viewport: innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        viewportWidth: innerWidth,
      }));
      expect(layout.sheetBottom).toBeLessThanOrEqual(layout.viewport);
      expect(layout.scrollWidth).toBe(layout.viewportWidth);
      await page.screenshot({ path: `${directory}/g3/${name}-${layout.viewport}.jpg`, quality: 88, animations: "disabled" });
    };
    const stills = async (name: string) => {
      await Promise.all([capture(hd, name), capture(sd, name), capture(portrait, name)]);
      for (const content of await portrait.locator(".recap-board, .match-card :is(h1, h2, table, .stat-chart)").all()) {
        await expect(content).toBeInViewport({ ratio: .999 });
      }
    };

    // Take the archive cold before the next round begins on this same server.
    const cold = now;
    await take(archive);
    await showing(archive.id, "results");
    await expect(view[0].getByTestId("actual-board")).toBeVisible();
    await expect(view[0].locator(".live-player.black").first()).toContainText(archive.black.name);
    await expect(view[0].locator(".live-player.white").first()).toContainText(archive.white.name);
    tick(cold + 4_000);
    await showing(archive.id, "results", 0);
    tick(cold + 8_000);
    await showing(archive.id, "results", 2);
    await hd.reload();
    await showing(archive.id, "results", 2);
    await app.close(); app = start(); await listen(port);
    await showing(archive.id, "results", 2);

    await take(live);
    await Promise.all(view.map(async output => {
      await expect(output).toHaveAttribute("data-state", "waiting");
      await expect(output).toHaveAttribute("data-game-id", live.id);
      await expect(output).toHaveAttribute("data-replay-game", archive.id);
      await expect(output.getByRole("timer")).toBeVisible();
    }));
    const replay = (await portrait.getByTestId("replay-board").boundingBox())!;
    const details = (await portrait.locator(".waiting-details").boundingBox())!;
    expect(replay.y + replay.height <= details.y || details.y + details.height <= replay.y).toBe(true);
    await expect(portrait.getByRole("timer")).toBeInViewport({ ratio: .999 });
    await expect(portrait.getByTestId("replay-board")).toBeInViewport({ ratio: .999 });
    await portrait.screenshot({ path: `${directory}/g3/waiting-1280.jpg`, quality: 88 });
    livePly = 1;
    tick(now + 15_000);
    const pendingAt = now;
    await Promise.all(view.map(output => expect(output).toHaveAttribute("data-state", "underway")));
    tick(pendingAt + 6000); // The move holds the board before the first comparison.
    await expect(view[0].getByText("White eval · pawns")).toBeVisible();
    const sourceRoot = await snapshot();
    expect(sourceRoot.position?.moves).toEqual(["O-O-O"]);
    await operator.bringToFront();
    await operator.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const format = operator.getByRole("combobox", { name: "Preview format" });
    const preview = operator.frameLocator('iframe[title="Programme preview"]');
    for (const [orientation, route, linkName, copyName] of [
      ["portrait", "/programmevertical", "Open vertical programme", "Copy vertical programme URL"],
      ["landscape", "/programme", "Open programme", "Copy programme URL"],
    ] as const) {
      await format.selectOption(orientation);
      await expect(preview.locator("#app")).toHaveAttribute("data-orientation", orientation);
      for (const output of view) {
        await expect(output).toHaveAttribute("data-instance", sourceRoot.live!.scene.instance);
        await expect(output.getByTestId("actual-board")).toHaveAttribute("data-fen", sourceRoot.position!.actual.fen);
      }
      await expect(operator.getByRole("link", { name: linkName, exact: true })).toHaveAttribute("href", route);
      await operator.getByRole("button", { name: copyName, exact: true }).click();
      await expect.poll(() => operator.evaluate(() => navigator.clipboard.readText())).toBe(base + route);
    }
    tick(pendingAt + 6050);
    livePly = sans.length; liveResult = finalResult;
    tick(pendingAt + 15_000);
    const finishedAt = now;
    await showing(live.id, "results");
    await stills("result");
    await mkdir(`${directory}/videos`, { recursive: true });
    await sd.screencast.start({ path: `${directory}/videos/g3-result-to-recap-720p.webm`, size: sd.viewportSize()! });
    await sd.waitForTimeout(600);
    tick(finishedAt + 3_999);
    await expect(view[0].getByTestId("actual-board")).toBeVisible();
    tick(finishedAt + 4_000);
    await showing(live.id, "results", 0);
    await sd.waitForTimeout(700);
    await sd.screencast.stop();

    const board = new Chess(startFen);
    for (const [index, san] of sans.entries()) {
      const move = board.move(san), ply = index + 1;
      const offset = 4_000 + 2_000 * ply;
      tick(finishedAt + offset);
      await showing(live.id, offset < 12_000 ? "results" : "accuracy", ply);
      await Promise.all(view.map(output => expect(output.getByTestId("replay-board")).toHaveAttribute("data-fen", move.after)));
      expect((await snapshot()).recap!.replay!.frame.san).toBe(san);
      if (ply === 3) await stills("replay");
    }
    tick(finishedAt + 24_000);
    await showing(live.id, "thinks");
    await expect(view[0].getByRole("row").filter({hasText: "1.O-O-O"}).getByText("00:00:12").first()).toBeVisible();

    tick(finishedAt + 48_000);
    await showing(live.id, "numbers");
    await expect(view[1].getByRole("row", { name: "Lichess accuracy 90% 96%" })).toBeVisible();
    await expect(view[1].getByRole("row", { name: "Average centipawn loss 12 12" })).toBeVisible();
    await stills("numbers");

    tick(finishedAt + 60_000);
    await showing(live.id, "time");
    await expect(view[0].getByText("White · 2/3 moves timed")).toBeVisible();
    await expect(view[0].locator(".recap-time-totals").getByText("00:00:12", { exact: true })).toBeVisible();
    await expect(view[0].locator(".recap-time-totals").getByText("00:00:43", { exact: true })).toBeVisible();
    await expect(view[0].getByRole("img", { name: "Recorded cumulative time (hh:mm:ss)" }).getByText("0", { exact: true }).last()).toBeVisible();
    await stills("time");

    await sd.emulateMedia({ reducedMotion: "reduce" });
    tick(finishedAt + 72_000);
    await showing(live.id, "evaluation", 2);
    await expect(view[1].getByText("Sesse 7/7 · Leela 7/7 positions")).toBeVisible();
    await expect(view[1].getByRole("img", { name: "White evaluation · pawns" }).locator("circle")).toHaveCount(7);
    await expect(view[1].getByRole("img", { name: "Leela · Probability (%)" }).locator("circle")).toHaveCount(21);
    expect(await view[1].locator(".live-sheet").evaluate(node => getComputedStyle(node).animationName)).toBe("none");
    await stills("evaluation");
    const beforeRestart = await snapshot();
    await app.close(); app = start(); await listen(port);
    await showing(live.id, "evaluation", 2);
    const restored = await snapshot();
    expect(restored.recap!.replay!.frame).toEqual(beforeRestart.recap!.replay!.frame);
    expect(restored.matchRecap!.latest!.samples).toEqual(beforeRestart.matchRecap!.latest!.samples);

    // The summary rotation wraps while the independent replay continues. A correction takes over both.
    tick(finishedAt + 84_000);
    await showing(live.id, "match-analysis");
    await expect(view[1].getByRole("row", { name: "Inaccuracies 2 2" })).toBeVisible();
    tick(finishedAt + 96_000);
    await showing(live.id, "results");
    liveResult = "*";
    tick(now + 15_000);
    await Promise.all(view.map(output => expect(output).toHaveAttribute("data-state", "underway")));
    await expect(view[0].getByTestId("replay-board")).toHaveCount(0);

    delayMs = 60_000;
    await app.close(); app = start(); await listen(port);
    const delayedTake = now;
    livePly = 0; liveResult = "1-0";
    await take(archive);
    await showing(archive.id, "results"); // Cached, revalidated archive already covers the delay.
    await take(live);
    await expect.poll(() => Number(journal.prepare("SELECT MAX(epoch) AS epoch FROM feed_events WHERE source='authority'").get()!.epoch)).toBe(4);
    tick(delayedTake + 59_999);
    await Promise.all(view.map(output => expect(output).toHaveAttribute("data-state", "buffering")));
    await expect(view[0].getByText("1–0", { exact: true })).toHaveCount(0);
    tick(delayedTake + 60_000);
    await showing(live.id, "results");
    await expect(view[0].getByText("1–0", { exact: true })).toBeVisible();
    tick(delayedTake + 150_000);
    await expect(view[0]).toHaveAttribute("data-state", "finished");
    await expect(view[0].getByTestId("replay-board")).toHaveCount(0); // Explicit zero-ply result.
  } finally {
    journal.close();
    await Promise.all([hdBrowser.close(), sdBrowser.close(), operator.close(), portrait.close()]);
    await app.close();
    await rm(temp, { recursive: true, force: true });
  }
});
