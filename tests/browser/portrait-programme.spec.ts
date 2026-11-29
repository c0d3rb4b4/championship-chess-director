import { expect, test, type Locator, type Page } from "@playwright/test";
import { Director } from "../../src/server/director.js";
import { programmeStream } from "./programme-stream.js";

const media = "test-results/provider-screenshots/portrait";

async function expectCanvas(page: Page, orientation: "portrait" | "landscape") {
  await expect(page.locator("#app")).toHaveAttribute("data-orientation", orientation);
  const { width, height } = page.viewportSize()!;
  const ratio = orientation === "portrait" ? 9 / 16 : 16 / 9;
  const canvasWidth = Math.min(width, height * ratio);
  const canvasHeight = Math.min(height, width / ratio);
  // Two viewports can share an orientation before the resize event updates the scale.
  await expect.poll(() => page.getByTestId("programme").boundingBox()).toEqual({
    width: expect.closeTo(canvasWidth, 1), height: expect.closeTo(canvasHeight, 1),
    x: expect.closeTo((width - canvasWidth) / 2, 1), y: expect.closeTo((height - canvasHeight) / 2, 1),
  });
}

test("programme follows the viewport and the dedicated portrait output stays centred in a wide source", async ({ page }) => {
  const initial = new Director().advanceTo(77000);
  await programmeStream(page, initial);
  await page.route("**/api/programme", route => route.fulfill({ json: initial }));
  await page.goto("/programme");
  const board = page.getByTestId("actual-board");
  await expect(board).toHaveAttribute("data-fen", initial.actual.fen);
  const original = await board.elementHandle();
  for (const size of [{ width: 1280, height: 720 }, { width: 720, height: 721 },
    { width: 720, height: 720 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await expectCanvas(page, size.height > size.width ? "portrait" : "landscape");
    await expect(page.getByTestId("programme")).toHaveAttribute("data-instance", initial.scene.instance);
    await expect(page.locator(".analysis-board")).toHaveAttribute("data-frame", String(initial.scene.frameIndex));
    expect(await original!.evaluate(el => el.isConnected)).toBe(true);
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/programmevertical");
  await expect(board).toHaveAttribute("data-fen", initial.actual.fen);
  await expectCanvas(page, "portrait");
  await expect(page.getByTestId("analysis-board")).toBeInViewport({ ratio: .999 });
});

async function bounds(locator: Locator) {
  await expect(locator).toBeInViewport({ ratio: .999 });
  return (await locator.boundingBox())!;
}

test("portrait keeps the board, scorecards, analysis, statistics and move interruption in frame", { tag: "@review-captures" }, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const director = new Director();
  const comparison = director.advanceTo(6000);
  const send = await programmeStream(page, comparison);
  await page.route("**/api/programme", route => route.fulfill({ json: comparison }));
  await page.goto("/programmevertical");
  const actual = page.getByTestId("actual-board");
  await expect(actual).toHaveAttribute("data-fen", comparison.actual.fen);

  for (const width of [1080, 720]) {
    await page.setViewportSize({ width, height: width * 16 / 9 });
    await expectCanvas(page, "portrait");
    const board = await bounds(actual);
    expect(board.width).toBeCloseTo(board.height, 1);
    expect(board.width).toBeGreaterThan(width / 2);
    const bar = await bounds(page.locator(".board-evaluation"));
    expect(bar.y).toBeCloseTo(board.y, 1);
    expect(bar.height).toBeCloseTo(board.height, 1);
    const readout = await bounds(page.locator(".board-eval-readout"));
    expect(readout.y + readout.height).toBeLessThan(board.y);
    const black = await bounds(page.getByRole("group", { name: "Black", exact: true }));
    const white = await bounds(page.getByRole("group", { name: "White", exact: true }));
    expect(black.y + black.height).toBeLessThanOrEqual(board.y);
    expect(white.y).toBeGreaterThanOrEqual(board.y + board.height);
    for (const selector of [".sesse table", ".leela table", ".wdl-values", ".leela-eval", ".played-moves ol"]) {
      await bounds(page.locator(selector));
    }
    await page.screenshot({ path: `${media}/comparison-${width}.jpg`, quality: 88 });
  }

  for (const [time, panel] of [[20000, "time"], [40000, "history"], [60000, "numbers"]] as const) {
    await send(director.advanceTo(time));
    const card = page.locator(`.comparison-panel [data-panel="${panel}"]`);
    await bounds(card);
    for (const graphic of await card.locator("svg,table").all()) await bounds(graphic);
    await page.screenshot({ path: `${media}/${panel}-720.jpg`, quality: 88 });
  }

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await send(director.advanceTo(77000));
  const analysis = page.getByTestId("analysis-board");
  await expect(analysis).toBeInViewport({ ratio: .999 });
  const live = await bounds(actual), line = await bounds(analysis);
  expect(live.width).toBeLessThan(line.width);
  expect(live.x + live.width <= line.x || line.x + line.width <= live.x ||
    live.y + live.height <= line.y || line.y + line.height <= live.y).toBe(true);
  await bounds(page.locator(".variation-rail"));
  await page.screenshot({ path: `${media}/spotlight-720.jpg`, quality: 88, animations: "disabled" });

  const played = director.command("release-move");
  await send(played);
  await expect(actual).toHaveAttribute("data-fen", played.actual.fen);
  await expect(analysis).toHaveCount(0);
  await expect(page.locator(".spotlight-layer")).toHaveCount(0);
  await expect(actual.locator("[data-last-move-square]")).toHaveCount(2);
  expect((await bounds(actual)).width).toBeGreaterThan(live.width);
});
