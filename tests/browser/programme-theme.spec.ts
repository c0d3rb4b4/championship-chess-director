import { expect, test } from "@playwright/test";
import { rehearsal } from "../support/unattended.js";

test("the operator changes the on-air theme without restarting the live scene", async ({ browser }) => {
  const app = await rehearsal(0, "pgn");
  const operator = await browser.newPage();
  const hd = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const compact = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const preview = operator.frameLocator('iframe[title="Programme preview"]').getByTestId("programme");
  const viewers = [hd, compact].map(page => page.getByTestId("programme"));
  const outputs = [preview, ...viewers];
  const classic = operator.getByRole("button", { name: "Classic", exact: true });
  const afterDark = operator.getByRole("button", { name: "After Dark", exact: true });
  const pulse = operator.getByRole("button", { name: "Pulse", exact: true });
  const stageBackground = () => Promise.all(viewers.map(output => output.evaluate(el => getComputedStyle(el).background)));
  const navigation = () => Promise.all([
    operator.goto(`${app.base}/operator`), hd.goto(`${app.base}/programme`), compact.goto(`${app.base}/programme`),
  ]);
  const assertTheme = async (theme: "classic" | "after-dark" | "pulse") => {
    await Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-theme", theme)));
    await expect(classic).toHaveAttribute("aria-pressed", String(theme === "classic"));
    await expect(afterDark).toHaveAttribute("aria-pressed", String(theme === "after-dark"));
    await expect(pulse).toHaveAttribute("aria-pressed", String(theme === "pulse"));
  };

  try {
    // Loopback exposes randomUUID even over HTTP. Exercise the operator with
    // the same crypto API it gets on a plain HTTP LAN origin.
    await operator.addInitScript(() => {
      Object.defineProperty(crypto, "randomUUID", { value: undefined });
    });
    await navigation();
    await assertTheme("pulse");
    await classic.click();
    await assertTheme("classic");
    await operator.getByRole("combobox", { name: "Championship game" }).selectOption(app.game.id);
    await operator.getByRole("button", { name: "Take Game 1 to programme" }).click();
    await expect(operator.locator("#command-status")).toHaveText("Selected game on programme.");
    await app.tick(0);
    app.score(["e4", "e5"]);
    const live = (await app.tick(1000)).live!;
    const assertLiveScene = async () => {
      await Promise.all(outputs.map(async output => {
        await expect(output).toHaveAttribute("data-instance", live.scene.instance);
        await expect(output.getByTestId("actual-board")).toHaveAttribute("data-fen", app.board.fen());
      }));
    };
    await assertLiveScene();
    const classicBackground = await stageBackground();

    await afterDark.click();
    await assertTheme("after-dark");
    await assertLiveScene();
    for (const [index, background] of (await stageBackground()).entries()) {
      expect(background).not.toBe(classicBackground[index]);
    }

    await Promise.all([operator.reload(), hd.reload(), compact.reload()]);
    await assertTheme("after-dark");
    await app.restart();
    await navigation();
    await assertTheme("after-dark");

    await classic.click();
    await assertTheme("classic");
    expect(await stageBackground()).toEqual(classicBackground);
  } finally {
    await Promise.all([operator, hd, compact].map(page => page.close()));
    await app.close();
  }
});
