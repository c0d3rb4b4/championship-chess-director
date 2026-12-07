import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { rehearsal } from "../support/unattended.js";

test("Sesse history grades moves on both outputs and replaces a corrected blunder", { tag: "@review-captures" }, async ({ page }) => {
  const catalogue = loadCatalogue();
  catalogue.eventName = "Game in numbers rehearsal";
  catalogue.games[0].white.name = "Alex Morgan";
  catalogue.games[0].black.name = "Jordan Lee";
  const app = await rehearsal(0, "sesse", 1, undefined, catalogue);
  const moves = ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6"];
  try {
    app.score(moves, "*", 7200, [0,0,0,0,0,0,400]);
    await app.command({ command: "select-game", gameId: app.game.id, selectionEpoch: 0 });
    await app.tick(0);
    await app.command({ command: "set-stockfish", selectionEpoch: 1, value: { depth: 8, seconds: 1 } });
    const showNumbers = async (from: number) => {
      for (let ms = from; ms < from + 120_000; ms += 1000) {
        const state = await app.tick(ms);
        if (state.live?.scene.kind === "thinking" && state.live.panel === "numbers") return ms;
      }
      throw Error("Game in numbers did not rotate into view");
    };
    const at = await showNumbers(7000);
    await page.goto(app.base + "/programme");
    const numbers = page.locator('[data-panel="numbers"]');
    const counts = numbers.getByRole("row", { name: /Moves analysed/ });
    await expect(counts).toHaveAccessibleName("Moves analysed 3/3 3/3");
    const blackBlunders = numbers.getByRole("row", { name: /^Blunders/ }).getByRole("cell").last();
    await expect(blackBlunders).toHaveText("1");
    const accuracy = numbers.getByRole("row", { name: /Sesse accuracy/ });
    await expect(accuracy).toHaveAccessibleName(/Sesse accuracy [\d.]+% [\d.]+%/);
    const results = await accuracy.innerText();
    const directory = "test-results/provider-screenshots/game-numbers";
    await mkdir(directory, { recursive: true });
    for (const [width, height] of [[1920, 1080], [1280, 720], [360, 640]]) {
      await page.setViewportSize({ width, height });
      await expect(counts).toBeInViewport({ ratio: .999 });
      await expect(accuracy).toHaveText(results.replaceAll(/\s+/g, " ").trim(), { useInnerText: true });
      await page.screenshot({ path: `${directory}/numbers-${width}.jpg`, quality: 86 });
    }

    app.score([...moves.slice(0, -1), "g6"], "*", 7200, [0,0,0,0,0,0,0]);
    await app.tick(at + 1000);
    await showNumbers(at + 8000);
    await expect(counts).toHaveAccessibleName("Moves analysed 3/3 3/3");
    await expect(blackBlunders).toHaveText("0");
  } finally { await app.close(); }
});

test("PGN-only play leaves accuracy unavailable even with local Stockfish enabled", async ({ page }) => {
  const app = await rehearsal(0, "pgn");
  try {
    app.score(["e4", "e5", "Nf3", "Nc6"]);
    await app.command({ command: "select-game", gameId: app.game.id, selectionEpoch: 0 });
    await app.command({ command: "set-stockfish", selectionEpoch: 1, value: { depth: 8, seconds: 1 } });
    await app.tick(0);
    await app.tick(7000);
    await page.goto(app.base + "/programme");
    const numbers = page.locator('[data-panel="numbers"]');
    await expect(numbers.getByRole("row", { name: /accuracy/i }).getByRole("cell")).toHaveText(["—", "—"]);
    await expect(numbers.getByRole("row", { name: /Moves analysed/ })).toHaveAccessibleName("Moves analysed 0/2 0/2");
  } finally { await app.close(); }
});
