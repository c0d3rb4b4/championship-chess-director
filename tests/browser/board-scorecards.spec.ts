import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { Director } from "../../src/server/director.js";
import { demo } from "../../src/server/fixtures.js";
import { programmeStream } from "./programme-stream.js";

test("both players share a scoreboard beneath the board in both landscape scenes", { tag: "@review-captures" }, async ({ page }) => {
  const dir = "test-results/provider-screenshots/scorecards";
  await mkdir(dir, { recursive: true });
  const director = new Director();
  const comparison = director.advanceTo(6000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/programme", route => route.fulfill({ json: comparison }));
  const send = await programmeStream(page, comparison);
  await page.goto("/programme");
  await expect(page.locator(".connection-banner")).toBeHidden();
  const actual = page.getByTestId("actual-board");
  const black = page.getByRole("group", { name: "Black", exact: true });
  const white = page.getByRole("group", { name: "White", exact: true });
  const stockfish = page.locator(".pawn-bar i");
  const leela = page.locator(".leela .wdl");
  await expect(black).toContainText(demo.black);
  await expect(white).toContainText(demo.white);
  await expect(page.locator(".match-points")).toHaveText(["0", "0"]);
  await expect(page.locator(".match-meta")).toContainText("Game 1 of 1");
  await expect(white.locator("[data-clock]")).toHaveCSS("text-decoration-line", "underline");
  await expect(black.locator("[data-clock]")).toHaveCSS("text-decoration-line", "none");
  await expect(stockfish).toHaveAttribute("style", `width:${50 + comparison.engines[0].pawns! * 10}%`);
  await expect(leela.locator(".wdl-values > div")).toHaveText([/White win\s*30%/, /Draw\s*50%/, /Black win\s*20%/]);
  await expect(page.locator(".leela-eval")).toContainText("0.55 / 1");
  await expect(page.locator(".leela .eval-track i")).toHaveAttribute("style","width:55%");
  await expect(leela.locator(".wdl-bar i").nth(1)).toHaveAttribute("style", "width:50%");

  for (const [scene, width] of [["comparison", 768], ["spotlight", 416]] as const) {
    if (scene === "spotlight") {
      await send(director.advanceTo(77000));
      await expect(page.getByTestId("analysis-board")).toBeVisible();
    }
    for (const height of [1080, 720]) {
      await page.setViewportSize({ width: height * 16 / 9, height });
      await expect.poll(async () => (await actual.boundingBox())?.width)
        .toBeCloseTo(width * height / 1080, 1);
      const board = (await actual.boundingBox())!;
      for (const row of [black, white]) {
        await expect(row).toBeInViewport({ ratio: .999 });
        const bounds = (await row.boundingBox())!;
        expect(bounds.y).toBeGreaterThanOrEqual(board.y + board.height);
      }
      const label = (await page.locator(".board-eval-readout").boundingBox())!;
      expect(label.y).toBeGreaterThanOrEqual(board.y);
      expect(label.y + label.height).toBeLessThanOrEqual(board.y + board.height);
      expect(label.x + label.width).toBeLessThan(board.x);
      const left = (await white.boundingBox())!, right = (await black.boundingBox())!;
      expect(left.x + left.width).toBeLessThan(right.x);
      expect(left.y).toBeCloseTo(right.y, 1);
      await page.screenshot({ path: `${dir}/${scene}-${height}.png` });
    }
  }
  const played = director.command("release-move");
  await send(played);
  await expect(black).toHaveClass(/running/);
  await expect(stockfish).toHaveCount(0);
  await expect(leela).toHaveCount(0);

  const next = director.advanceTo(91000);
  next.engines[0].pawns = -2.3;
  next.engines[0].score = "-2.30";
  await send(next);
  await expect(stockfish).toHaveAttribute("style", "width:27%");
  await expect(leela).toHaveCount(0);
  await send(director.advanceTo(2_700_000));
  await expect(page.locator(".board-evaluation b")).toHaveText("-0.88");
  await expect(page.locator(".board-evaluation i")).toBeVisible();
  await page.screenshot({ path: dir + "/demo-exd4-720.png" });
});

test("an equal evaluation splits at rank four with the readout inside the light half", { tag: "@review-captures" }, async ({ page }) => {
  const snapshot = { ...new Director().advanceTo(6000), theme: "pulse" };
  const stockfish = snapshot.engines.find(engine => engine.id === "sesse")!;
  stockfish.pawns = 0;
  stockfish.score = "+0.00";
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/programme", route => route.fulfill({ json: snapshot }));
  await programmeStream(page, snapshot);
  await page.goto("/programme");
  const bar = page.locator(".board-evaluation");
  await expect(bar.locator("b")).toHaveText("+0.00");
  await expect(bar.locator(".board-eval-source")).toHaveText("SF");

  for (const height of [1080, 720]) {
    await page.setViewportSize({ width: height * 16 / 9, height });
    const board = page.getByTestId("actual-board");
    await expect.poll(async () => (await board.boundingBox())!.width).toBeCloseTo(768 * height / 1080, 1);
    const squares = (await board.boundingBox())!;
    const track = (await bar.boundingBox())!;
    const fill = (await bar.locator("i").boundingBox())!;
    expect(track.y).toBeCloseTo(squares.y, 1);
    expect(track.y + track.height).toBeCloseTo(squares.y + squares.height, 1);
    expect(fill.y).toBeCloseTo(squares.y + squares.height / 2, 1);
    const splitVisible = await bar.evaluate(element => {
      const fill = element.querySelector("i")!;
      const bounds = fill.getBoundingClientRect();
      return document.elementFromPoint(bounds.x + bounds.width / 2, bounds.top + 2) === fill;
    });
    expect(splitVisible).toBe(true);
    await page.screenshot({ path: `test-results/provider-screenshots/scorecards/equal-evaluation-${height}.jpg`, quality: 86 });
  }
});

test("evaluation readout aligns with the rail in landscape and portrait", { tag: "@review-captures" }, async ({ page }) => {
  const director = new Director();
  const snapshot = { ...director.advanceTo(6000), theme: "pulse" as const };
  const sf = snapshot.engines.find(engine => engine.id === "sesse")!;
  sf.pawns = 1.37;
  sf.score = "+1.37";
  await page.emulateMedia({ reducedMotion: "reduce" });
  const send = await programmeStream(page, snapshot);
  await page.route("**/api/programme", route => route.fulfill({ json: snapshot }));
  await page.goto("/programme");

  const rail = page.locator(".board-evaluation");
  const readout = rail.locator(".board-eval-readout");
  const board = page.getByTestId("actual-board");
  for (const [width, height] of [[1280, 720], [720, 1280], [320, 569]]) {
    const portrait = width < height;
    await page.setViewportSize({ width, height });
    await expect(page.locator("#app")).toHaveAttribute("data-orientation", portrait ? "portrait" : "landscape");
    for (const score of ["+1.37", "-12.34", "M-12"]) {
      sf.score = score;
      sf.pawns = score.startsWith("M") ? undefined : Number(score);
      await send({ ...snapshot, sequence: ++snapshot.sequence });
      await expect(readout.locator("b")).toHaveText(score);
      const track = (await rail.boundingBox())!;
      const label = (await readout.boundingBox())!;
      const squares = (await board.boundingBox())!;
      expect(track.y).toBeCloseTo(squares.y, 1);
      expect(track.height).toBeCloseTo(squares.height, 1);
      expect(label.x).toBeGreaterThanOrEqual(track.x);
      expect(label.x + label.width).toBeLessThanOrEqual(track.x + track.width + .01);
      expect(label.y).toBeGreaterThanOrEqual(track.y);
      expect(label.y + label.height).toBeLessThanOrEqual(track.y + track.height);
      const light = score === "+1.37";
      await expect(rail).toHaveAttribute("data-label-end", light ? "white" : "black");
      await expect(readout).toHaveCSS("color", light ? "rgb(22, 25, 32)" : "rgb(255, 255, 255)");
      const text = await readout.locator("b").evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().toJSON();
      });
      expect(text.left).toBeGreaterThanOrEqual(track.x);
      expect(text.right).toBeLessThanOrEqual(track.x + track.width);
      if (score === "+1.37") await page.screenshot({
        path: `test-results/provider-screenshots/scorecards/rail-${width}x${height}.jpg`, quality: 93,
      });
    }
  }
});
