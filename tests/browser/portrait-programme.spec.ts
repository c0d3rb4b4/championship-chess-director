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
    expect(readout.y).toBeGreaterThanOrEqual(board.y);
    expect(readout.y + readout.height).toBeLessThanOrEqual(board.y + board.height);
    const black = await bounds(page.getByRole("group", { name: "Black", exact: true }));
    const white = await bounds(page.getByRole("group", { name: "White", exact: true }));
    expect(readout.y + readout.height).toBeLessThan(black.y);
    expect(black.y).toBeCloseTo(white.y, 1);
    expect(white.x + white.width).toBeLessThan(black.x);
    expect(white.y).toBeGreaterThanOrEqual(board.y + board.height);
    for (const selector of [".sesse table", ".leela table", ".wdl-values", ".leela-eval", ".match-strip"]) {
      await bounds(page.locator(selector));
    }
    const outcomes = await bounds(page.locator(".leela .wdl"));
    const moves = await bounds(page.locator(".match-strip"));
    expect(moves.y + moves.height).toBeLessThan(outcomes.y);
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
  const footer = await bounds(page.locator(".match-strip"));
  const analysisLabel = await bounds(page.locator(".analysis-region h2"));
  expect(analysisLabel.y - footer.y - footer.height).toBeGreaterThan(4);
  await page.screenshot({ path: `${media}/spotlight-720.jpg`, quality: 88, animations: "disabled" });

  const played = director.command("release-move");
  await send(played);
  await expect(actual).toHaveAttribute("data-fen", played.actual.fen);
  await expect(analysis).toHaveCount(0);
  await expect(page.locator(".spotlight-layer")).toHaveCount(0);
  await expect(actual.locator("[data-last-move-square]")).toHaveCount(2);
  expect((await bounds(actual)).width).toBeGreaterThan(live.width);
});

test("one released history keeps the missing terminal Leela ply through rotation and backfill", async ({ page }) => {
  const snapshot = new Director().advanceTo(156000);
  const send = await programmeStream(page, snapshot);
  await page.route("**/api/programme", route => route.fulfill({json: snapshot}));
  await page.goto("/programme");
  const board = page.getByTestId("actual-board");
  await expect(board).toHaveAttribute("data-fen", snapshot.actual.fen);
  const charts = page.locator(".phone-chart");
  await page.setViewportSize({width:320,height:569});
  await expect(charts).toHaveCount(2);
  await expect(charts.first()).toContainText("10…exd4 · 21/21");
  await expect(charts.last()).toContainText("10.d4 · 20/21");
  await expect(charts.first().locator(".move-tick")).toHaveCount(0);
  await expect(charts.last().locator(".move-tick")).toHaveText(["0","5","10…exd4"]);
  await expect(charts.locator("circle")).toHaveCount(0);
  const original = await board.elementHandle();
  for (const row of snapshot.history) delete row.leela;
  const observed = { percentages: [15,70,15] as [number,number,number], observedMs:156000, version:2 };
  for (const index of [1,3,4,20]) snapshot.history[index].leela = observed;
  await send({...snapshot,sequence:++snapshot.sequence});
  const series = charts.last().locator("g[data-last-index]");
  await expect(series).toHaveCount(3);
  for (const line of await series.all()) {
    await expect(line).toHaveAttribute("data-last-index","20");
    await expect(line.locator("circle")).toHaveCount(2);
    expect((await line.locator("path").getAttribute("d"))!.match(/M/g)).toHaveLength(3);
  }
  await page.setViewportSize({width:1280,height:720});
  await expect(charts).toHaveCount(0);
  await expect(page.locator(".stat-chart").last().locator("circle")).toHaveCount(12);
  expect(await original!.evaluate(el => el.isConnected)).toBe(true);
});

test("phone type survives the canvas transform in each theme and the spotlight", async ({ page }) => {
  await page.setViewportSize({width:320,height:569});
  await page.emulateMedia({reducedMotion:"reduce"});
  const director = new Director();
  const initial = director.advanceTo(6000);
  const send = await programmeStream(page,initial);
  await page.route("**/api/programme", route => route.fulfill({json:initial}));
  await page.goto("/programmevertical");
  for (const [i,theme] of ["classic","after-dark","meridian","pulse"].entries()) {
    await send({...initial, sequence:initial.sequence+i+1, theme} as typeof initial);
    await expect(page.getByTestId("programme")).toHaveAttribute("data-theme",theme);
    for (const [selector,min] of [[".player-name",14],["[data-clock]",14],[".board-eval-source",12],
      [".board-eval-readout b",14],[".wdl-values strong",14],[".event h1",18]] as const) {
      const px = await page.locator(selector).first().evaluate(el => {
        const stage = el.closest<HTMLElement>(".programme")!;
        return parseFloat(getComputedStyle(el).fontSize)*stage.getBoundingClientRect().width/stage.offsetWidth;
      });
      expect(px,selector).toBeGreaterThanOrEqual(min);
    }
  }
  const spot = director.advanceTo(79000);
  await send({...spot,sequence:initial.sequence+5});
  await expect(page.locator(".variation-rail li")).toHaveCount(3);
  await expect(page.locator(".variation-rail li.current")).toHaveText(spot.scene.frames![spot.scene.frameIndex!].moveLabel);
  await expect(page.locator(".analysis-region h2")).toBeInViewport({ratio:.999});
});

test("portrait detail follows released scene time across reload and yields to a played move", async ({ page }) => {
  await page.setViewportSize({width:390,height:693});
  const director = new Director();
  let snapshot = director.advanceTo(6000);
  const send = await programmeStream(page);
  await page.route("**/api/programme", route => route.fulfill({json:snapshot}));
  await page.goto("/programme");
  await send(snapshot);
  await expect(page.locator(".engine-sheet")).toHaveCount(2);
  snapshot = director.advanceTo(13000);
  await send(snapshot);
  await expect(page.locator(".engine-sheet")).toHaveCount(1);
  await expect(page.locator(".sesse tbody tr").last().locator("td").first()).not.toBeEmpty();
  await page.reload();
  await send(snapshot);
  await expect(page.locator(".sesse tbody tr")).toHaveCount(3);
  await expect(page.locator(".leela")).toHaveCount(0);
  snapshot = director.advanceTo(17000);
  await send(snapshot);
  await expect(page.locator(".leela tbody tr")).toHaveCount(3);
  snapshot = director.command("release-move");
  await send(snapshot);
  await expect(page.getByTestId("actual-board")).toHaveAttribute("data-fen",snapshot.actual.fen);
  await expect(page.locator(".comparison-panel:not([data-departing]) .last-move")).toContainText("10.d4");
});
