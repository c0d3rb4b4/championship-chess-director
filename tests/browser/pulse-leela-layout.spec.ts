import { expect, test, type Locator } from "@playwright/test";
import { boardFrame, replay } from "../../src/server/fixtures.js";
import { Recap } from "../../src/server/recap.js";
import { defaultMusicTuning, defaultPulsePhase, pulsePalettes } from "../../src/shared/themes.js";
import type { LiveAnalysis, RealProgramme } from "../../src/shared/types.js";
import { programmeStream } from "./programme-stream.js";

// Reconstruct the published Game 12 screen after 13.Qd2, including its decimal outcomes.
function gameTwelve(): RealProgramme {
  const startFen = "r3k2r/1ppqbpp1/p1npb2p/3Q4/4P2P/2P1BN2/PP3PP1/1K1R1B1R w kq - 0 13";
  const moves = ["Qd2"];
  const actual = boardFrame(replay(moves, startFen));
  const summary = { fen: actual.fen, plies: 25, lastSan: actual.san, result: null, observedAt: "2026-12-08T15:00:00Z" };
  const position = { actual, moves, startFen, revision: 1, summary };
  const candidates = [
    { moves: ["O-O-O", "Nd4", "Nxd4", "Bxd4", "Rhg8"], score: "+0.04" },
    { moves: ["Rg8", "Nd4", "Nxd4", "cxd4", "d5"], score: "+0.12" },
    { moves: ["Bf6", "Nd4", "Nxd4", "Bxd4", "Bxd4"], score: "+0.21" },
  ];
  const leela: LiveAnalysis = { line: candidates[0].moves, candidates, wdl: [17.1, 68.3, 14.6],
    leelaOneMillionWdl: [17.1, 68.3, 14.6], progress: { firstAt: 0, count: 2, ready: true } };
  return {
    mode: "REAL", state: "underway", sequence: 1, selectionEpoch: 1, eventName: "FIDE World Chess Championship 2026",
    timeZone: "Europe/Zurich", game: { id: "game-12", order: 12, label: "Game 12", scheduledStart: null,
      white: { id: "46616543", name: "Gukesh D" }, black: { id: "14205483", name: "Javokhir Sindarov" } },
    theme: "pulse", pulsePalette: "cobalt-rose", visualization: "spectrum", musicTuning: defaultMusicTuning, pulsePhase: defaultPulsePhase,
    position, summary, analysis: { leela }, scheduledGames: 14, matchScore: { white: 5, black: 6 },
    live: { rootKey: actual.fen, panel: "comparison", scene: { kind: "thinking", title: "Engine comparison", instance: "comparison" },
      clocks: { whiteMs: 5202000, blackMs: 5677000 }, thinkMs: 18000,
      facts: new Recap("game-12", position, 0, { roots: [], samples: [], history: [] }).facts },
  };
}

// A grid box can fit while its text paints over the next column. Measure the rendered text itself.
function textBounds(locator: Locator) {
  return locator.evaluateAll(nodes => nodes.map(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    const column = node.closest(".wdl-values > div, .leela-eval")!.getBoundingClientRect();
    return { text: node.textContent, left, right, top, bottom, columnLeft: column.left, columnRight: column.right };
  }));
}

for (const { id: palette } of pulsePalettes) {
  test(`Pulse ${palette} keeps Leela outcomes and evaluation apart`, { tag: "@review-captures" }, async ({ page }) => {
    const snapshot = gameTwelve();
    snapshot.pulsePalette = palette;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/programme", route => route.fulfill({ json: snapshot }));
    const send = await programmeStream(page, snapshot);
    const leela = page.locator(".engine-sheet.leela");
    const values = leela.locator(".wdl-values strong");
    for (const paired of [false, true]) {
      if (paired) {
        snapshot.analysis!.sesse = { line: ["O-O-O"], candidates: [{ moves: ["O-O-O"], score: "+0.04" }], whiteScore: "+0.04", pawns: 0.04,
          progress: { firstAt: 0, count: 2, ready: true } };
        // The fallback evaluation has a different, wider score and caption.
        delete snapshot.analysis!.leela!.leelaOneMillionWdl;
        snapshot.sequence++;
      }
      for (const [width, height] of [[1920, 1080], [1280, 720], [1080, 1920], [320, 569]]) {
        await page.setViewportSize({ width, height });
        await page.goto(width > height ? "/programme" : "/programmevertical");
        if (paired) await send(snapshot);
        await expect(values).toHaveText(["17.1%", "68.3%", "14.6%"]);
        await expect(leela.locator(".leela-eval span")).toHaveText(paired ? "White expected score" : "White eval · 1M nodes");
        await expect(leela.locator(".leela-eval strong")).toHaveText(paired ? "0.51 / 1" : "+0.06");
        await expect(page.locator(".engine-sheet.sesse")).toHaveCount(paired ? 1 : 0);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `test-results/provider-screenshots/pulse-leela/${palette}-${paired ? "paired" : "single"}-${width}.jpg`, quality: 88 });
        const blocks = await textBounds(leela.locator(".wdl-values span, .wdl-values strong, .leela-eval span, .leela-eval strong"));
        const margin = (width > height ? width / 1920 : width / 1080) * 4;
        for (const [i, a] of blocks.entries()) {
          expect(a.left).toBeGreaterThanOrEqual(Math.max(0, a.columnLeft) - .1);
          expect(a.right).toBeLessThanOrEqual(Math.min(width, a.columnRight) + .1);
          expect(a.bottom).toBeLessThanOrEqual(height + .1);
          for (const b of blocks.slice(i + 1)) {
            const clear = a.right + margin <= b.left || b.right + margin <= a.left || a.bottom <= b.top + .1 || b.bottom <= a.top + .1;
            expect(clear, `Text collision at ${width}×${height} between ${JSON.stringify(a)} and ${JSON.stringify(b)}`).toBe(true);
          }
        }
      }
    }
  });
}

test("live-board picks arrive independently and follow the actual board through a scene change", async ({ page }) => {
  const s = gameTwelve();
  const live = s.live!, leela = s.analysis!.leela!;
  s.analysis = {};
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/programme", route => route.fulfill({ json: s }));
  const send = await programmeStream(page, s);
  const publish = () => { s.sequence++; return send(s); };
  await page.goto("/programme");
  const legend = page.locator(".prediction-legend");
  const arrows = page.getByTestId("actual-board").locator(".prediction-arrows path");
  await expect(legend).toBeVisible();
  await expect(legend.locator(".awaiting-pick")).toHaveCount(3);
  await expect(arrows).toHaveCount(0);

  s.analysis.leela = leela;
  await publish();
  await expect(arrows).toHaveCount(1);
  await expect(legend.locator(".has-pick")).toContainText("Leela O-O-O");
  expect(await page.locator(".leela tbody tr").count()).toBe(2);

  live.panel = "numbers";
  live.maia = { moves: [{ san: "O-O-O", uci: "e8c8", probability: .53 }], chances: [.05, .88, .07] };
  await publish();
  await expect(arrows).toHaveCount(2);
  await expect(page.locator("main")).toHaveAttribute("data-panel", "numbers");
  s.analysis.sesse = { line: leela.line, candidates: leela.candidates, whiteScore: "+0.03", pawns: .03 };
  await publish();
  await expect(arrows).toHaveCount(3);
  const silhouettes = await arrows.evaluateAll(paths => paths.map(path => path.getAttribute("d")));
  expect(new Set(silhouettes).size).toBe(3);
  expect(await arrows.first().evaluate(path => parseFloat(getComputedStyle(path).fillOpacity))).toBeLessThan(.65);

  live.panel = "comparison";
  await publish();
  for (const [width, height] of [[1920, 1080], [360, 640]]) {
    await page.setViewportSize({ width, height });
    for (const engine of ["sesse", "leela"]) await expect(page.locator(`.engine-sheet.${engine} tbody tr`)).toHaveCount(2);
    const maia = page.getByRole("region", { name: "Maia human prediction" });
    await expect(maia).toBeInViewport({ ratio: .999 });
    await expect(maia.locator(".maia-pick")).toContainText("O-O-O53%");
    await expect(maia).toContainText("88.0%");
  }
  live.scene = { kind: "spotlight", instance: "line", source: "leela", title: "Leela line", frames: [s.position!.actual], frameIndex: 0 };
  await publish();
  await expect(page.locator(".mini-actual .prediction-legend")).toBeVisible();
  await expect(arrows).toHaveCount(3);
  await expect(page.getByTestId("analysis-board").locator(".prediction-arrows path")).toHaveCount(0);

  s.interrupted = true;
  await publish();
  await expect(arrows).toHaveCount(0);
  await expect(legend.locator(".awaiting-pick")).toHaveCount(3);
});
