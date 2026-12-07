import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { rehearsal } from "../support/unattended.js";

test("the live ticker follows dual-engine agreement and clears on the played move", { tag: "@review-captures" }, async ({ page }) => {
  const catalogue = loadCatalogue();
  catalogue.eventName = "Critical position rehearsal";
  catalogue.games[0].white.name = "Alex Morgan";
  catalogue.games[0].black.name = "Jordan Lee";
  const app = await rehearsal(0, "both", 1, undefined, catalogue);
  const moves = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1"];
  try {
    app.score(moves);
    await app.command({ command: "select-game", gameId: app.game.id, selectionEpoch: 0 });
    await app.tick(0);
    await page.goto(app.base + "/programme");
    const ticker = page.getByRole("complementary", { name: "Critical position", includeHidden: true });
    await expect(page.getByRole("heading", { name: "Live board" })).toBeVisible();
    await expect(ticker).toBeHidden();
    async function analyse(t: number, sesse: string, leela?: string) {
      app.engine(t, { sesse, leela });
      await app.tick(t);
      await app.tick(t + 750);
    }
    await analyse(1000, "b5", "d6");
    await expect(ticker).toBeHidden();
    await analyse(7000, "b5", "b5");
    await expect(ticker.getByRole("status")).toContainText("6… b5");
    await expect(ticker).toContainText(/Stockfish · .+ costs \d+ win-chance points/);
    const directory = "test-results/provider-screenshots/only-move";
    await mkdir(directory, { recursive: true });
    for (const [width, height] of [[1920, 1080], [1280, 720], [360, 640]]) {
      await page.setViewportSize({ width, height });
      await expect(ticker).toBeInViewport({ ratio: .999 });
      const footer = (await ticker.boundingBox())!;
      const strip = (await page.locator(".match-strip").boundingBox())!;
      expect(strip.y + strip.height).toBeLessThanOrEqual(footer.y);
      await page.screenshot({ path: `${directory}/only-move-${width}.jpg`, quality: 86 });
    }
    await page.goto(app.base + "/programmevertical");
    await expect(ticker).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(ticker.locator(".critical-static")).toBeVisible();
    await expect(ticker.locator(".critical-scroll")).toBeHidden();
    app.score([...moves, "b5"]);
    await app.tick(9000);
    await expect(ticker).toBeHidden();
    await analyse(10500, "Bb3", "Bb3");
    await expect(ticker.getByRole("status")).toContainText("7. Bb3");
    // A new search with just one named line invalidates the previous complete list.
    await analyse(12000, "Bb3");
    await expect(ticker).toBeHidden();
    await analyse(13500, "Bb3", "d3");
    await expect(ticker).toBeHidden();
    await analyse(15000, "Bb3", "Bb3");
    await expect(ticker).toBeVisible();
    app.outage();
    await app.tick(17000);
    await expect(ticker).toBeHidden();
  } finally { await app.close(); }
});
