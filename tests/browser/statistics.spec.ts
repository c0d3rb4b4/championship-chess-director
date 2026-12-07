import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { Director } from "../../src/server/director.js";
import { demo } from "../../src/server/fixtures.js";
import type { ProgrammeSnapshot } from "../../src/shared/types.js";
import { programmeStream } from "./programme-stream.js";

test("ordinary panels fit both broadcast sizes with typical, missing and extended values", { tag: "@review-captures" }, async ({page}) => {
  test.setTimeout(90000);
  const dir = "test-results/provider-screenshots/statistics";
  await mkdir(dir, { recursive: true });
  let snapshot: ProgrammeSnapshot;
  const sendSnapshot = await programmeStream(page);
  await page.route("**/api/programme", route => route.fulfill({json:snapshot}));
  for (const [panel, atMs] of [["time",20000],["history",156000],["numbers",60000]] as const) {
    for (const variant of ["typical","missing","long"]) {
      snapshot = new Director().advanceTo(atMs);
      expect(snapshot.panel).toBe(panel);
      if (variant === "missing") {
        if (panel === "time") snapshot.moveTimes[14].elapsedMs = null;
        if (panel === "history") delete snapshot.history[0].leela;
      } else if (variant === "long") {
        if (panel === "time") snapshot.moveTimes[14].elapsedMs = 5800000;
        if (panel === "history") snapshot.history[demo.moves.length].sesse!.pawns = -12.85;
      }
      await page.goto("/programme");
      await sendSnapshot(snapshot);
      await expect(page.locator(".connection-banner")).toBeHidden();
      for (const height of [1080,720]) {
        await page.setViewportSize({width: height*16/9,height});
        await expect(page.getByTestId("actual-board")).toBeInViewport({ratio:.999});
        await expect(page.locator(".players")).toBeInViewport({ratio:.999});
        await expect(page.locator(".match-strip")).toBeInViewport({ratio:.999});
        {
          const card = page.locator(`[data-panel="${panel}"]`);
          await expect(card).toBeVisible();
          expect(await card.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
          const axes = panel === "time" ? ["Cumulative time used (hh:mm:ss)"] :
            panel === "history" ? ["Pawns", "Leela · Probability (%)"] : [];
          for (const name of axes) {
            const plot = card.getByRole("img", { name, exact: true });
            await expect(plot).toBeVisible();
            await expect(plot.locator('text[y="216"]').first()).toHaveText("0");
            expect(await plot.locator('text[y="216"]').count()).toBeLessThanOrEqual(7);
            await expect(plot.locator("circle").first()).toBeVisible();
          }
        }
        await page.screenshot({path:`${dir}/${panel}-${variant}-${height}.jpg`, quality:80});
      }
    }
  }
});

test("every programme panel yields once to the played move", async ({page}) => {
  // Inject ordered observations into the same listener used by the live SSE connection.
  const send = await programmeStream(page);
  for (const motion of ["reduce","no-preference"] as const) {
    await page.emulateMedia({reducedMotion:motion});
    for (const time of [0,20000,40000,60000]) {
      const director = new Director();
      const initial = director.advanceTo(Math.max(0, time-1));
      await page.route("**/api/programme",route => route.fulfill({json:initial}));
      await page.goto("/programme");
      const board = page.getByTestId("actual-board");
      await expect(board).toBeVisible();
      const originalBoard = await board.elementHandle();
      const strip = page.locator(".players");
      const bounds = await strip.boundingBox();
      const entering = director.advanceTo(time);
      await send(entering);
      if (time) await expect(page.locator("[data-panel]")).toHaveAttribute("data-panel",entering.panel);
      expect(await originalBoard!.evaluate(el => el.isConnected)).toBe(true);
      const card = page.locator(".comparison-panel");
      const entrance = await card.evaluateHandle(el => el.getAnimations()[0] ?? null);
      if (motion === "reduce") expect(await entrance.jsonValue()).toBeNull();
      else if (time) expect(await entrance.evaluate(animation => animation?.effect?.getComputedTiming().duration)).toBeGreaterThan(240);
      await send(director.advanceTo(time+1));
      expect(await card.evaluate((el, original) =>
        el.getAnimations().every(a => a === original), entrance)).toBe(true);
      await send(director.command("release-move"));
      await expect(page.getByTestId("programme")).toHaveAttribute("data-scene","actual-move");
      const outgoing = page.locator(".comparison-panel[data-departing]");
      const incoming = page.locator(".comparison-panel:not([data-departing])");
      if (motion === "no-preference") {
        await expect(outgoing).toHaveCount(1);
        await expect(outgoing).toHaveAttribute("aria-hidden", "true");
        await expect(page.locator(".actual-board-wrap")).toHaveAttribute("data-move-highlight-pending", "");
        await expect(incoming).toHaveCSS("opacity", "0");
        await page.getByTestId("programme").evaluate(programme => {
          programme.getAnimations({ subtree: true }).forEach(animation => animation.finish());
        });
        await expect(outgoing).toHaveCount(0);
      } else await expect(outgoing).toHaveCount(0);
      await expect(incoming.locator(".last-move strong")).toHaveText("10.d4");
      const moveCard = await incoming.locator(".last-move").elementHandle();
      // The pending card stays identical when the director leaves the move beat.
      await send(director.advanceTo(demo.events[0].atMs + 6000));
      await expect(page.getByTestId("programme")).toHaveAttribute("data-scene", "thinking");
      expect(await moveCard!.evaluate(el => el.isConnected)).toBe(true);
      expect(await incoming.evaluate(el => el.getAnimations().length)).toBe(0);
      expect(await strip.boundingBox()).toEqual(bounds);
      await page.unroute("**/api/programme");
    }
  }
});

test("the live tip, cumulative clock and longest thinks follow the released turn", async ({ page }) => {
  const s = new Director().advanceTo(20000);
  const send = await programmeStream(page, s);
  await page.route("**/api/programme", route => route.fulfill({ json: s }));
  await page.goto("/programme");
  for (const size of [{ width: 1280, height: 720 }, { width: 320, height: 569 }]) {
    await page.setViewportSize(size);
    s.thinkMs = 1544000;
    await send({ ...s, sequence: ++s.sequence });
    const table = page.getByRole("table", { name: "Longest thinks" });
    await expect(table.getByRole("row")).toHaveCount(5);
    await expect(table.getByRole("row").first()).toContainText(/00:25:44.*Alex Morgan\s*Now Move 10/);
    const tip = page.locator("[data-time-tip] > g");
    const first = await tip.getAttribute("transform");
    const total = page.locator("[data-running-total]");
    await expect(total).toHaveText("01:07:14");
    s.thinkMs += 1000;
    await send({ ...s, sequence: ++s.sequence });
    await expect(total).toHaveText("01:07:15");
    await expect(tip).not.toHaveAttribute("transform", first!);
    await expect(page.locator(".match-strip [data-think-time]")).toHaveText("25:45");
    const ranking = (await table.boundingBox())!, footer = (await page.locator(".match-strip").boundingBox())!;
    if (size.width < size.height) expect(footer.y + footer.height).toBeLessThan(ranking.y);
    else expect(footer.x + footer.width).toBeLessThan(ranking.x);
    await expect(page.locator(".venue-time")).toHaveText(/\d\d:\d\d:\d\d UTC/);
    delete s.thinkMs;
    await send({ ...s, sequence: ++s.sequence });
    await expect(tip).toHaveCount(0);
    await expect(table.locator(".active-think")).toHaveCount(0);
    await expect(page.locator("[data-think-time]")).toHaveText("—");
  }
});

test("the operator can change both Stockfish search limits and reload them", async ({ page }) => {
  await page.goto("/operator");
  const controls = page.locator("#local-engine");
  await controls.locator("summary").click();
  const depth = controls.getByLabel("Target depth (plies)");
  const seconds = controls.getByLabel("Seconds per position");
  await expect(depth).toHaveValue("12");
  await depth.fill("18");
  await seconds.fill("7");
  await controls.getByRole("button", { name: "Apply settings" }).click();
  await expect(page.locator("#command-status")).toHaveText("Local Stockfish settings saved.");
  await page.reload();
  await expect(depth).toHaveValue("18");
  await expect(seconds).toHaveValue("7");
  await controls.locator("summary").click();
  await depth.fill("12");
  await seconds.fill("5");
  await controls.getByRole("button", { name: "Apply settings" }).click();
  await expect(page.locator("#command-status")).toHaveText("Local Stockfish settings saved.");
});
