import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { rehearsal } from "../support/unattended.js";

test("a score-only game grades played moves on both outputs and replaces a corrected blunder", { tag: "@review-captures" }, async ({ page }) => {
  const catalogue = loadCatalogue();
  catalogue.eventName = "Game in numbers rehearsal";
  catalogue.games[0].white.name = "Alex Morgan";
  catalogue.games[0].black.name = "Jordan Lee";
  const app = await rehearsal(0, "pgn", 1, undefined, catalogue);
  const moves = ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6"];
  try {
    app.score(moves);
    await app.command({ command: "select-game", gameId: app.game.id, selectionEpoch: 0 });
    await app.tick(0);
    await app.command({ command: "set-stockfish", selectionEpoch: 1, value: { depth: 8, seconds: 1 } });
    await app.tick(7000);
    await page.goto(app.base + "/programme");
    const numbers = page.locator('[data-panel="numbers"]');
    const counts = numbers.getByRole("row", { name: /Moves analysed/ });
    await expect(counts).toHaveAccessibleName("Moves analysed 3/3 3/3");
    const blackBlunders = numbers.getByRole("row", { name: /^Blunders/ }).getByRole("cell").last();
    await expect(blackBlunders).toHaveText("1");
    const accuracy = numbers.getByRole("row", { name: /Stockfish accuracy/ });
    await expect(accuracy).toHaveAccessibleName(/Stockfish accuracy [\d.]+% [\d.]+%/);
    const results = await accuracy.innerText();
    const directory = "test-results/provider-screenshots/game-numbers";
    await mkdir(directory, { recursive: true });
    for (const [width, height] of [[1920, 1080], [1280, 720], [360, 640]]) {
      await page.setViewportSize({ width, height });
      await expect(counts).toBeInViewport({ ratio: .999 });
      await expect(accuracy).toHaveText(results.replaceAll(/\s+/g, " ").trim(), { useInnerText: true });
      await page.screenshot({ path: `${directory}/numbers-${width}.jpg`, quality: 86 });
    }

    app.score([...moves.slice(0, -1), "g6"]);
    await app.tick(8000);
    await app.tick(15000);
    await expect(counts).toHaveAccessibleName("Moves analysed 3/3 3/3");
    await expect(blackBlunders).toHaveText("0");
  } finally { await app.close(); }
});
