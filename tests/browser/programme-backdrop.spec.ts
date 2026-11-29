import { expect, test } from "@playwright/test";
import type { MusicFrame } from "../../src/shared/themes.js";
import { rehearsal } from "../support/unattended.js";

test("motion themes and a music source update the preview and independent programme", async ({ browser }) => {
  const app = await rehearsal(0, "pgn");
  const operator = await browser.newPage();
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const preview = operator.frameLocator('iframe[title="Programme preview"]').getByTestId("programme");
  const outputs = [preview, viewer.getByTestId("programme")];
  const canvases = outputs.map(output => output.locator("canvas.programme-backdrop"));
  const boards = outputs.map(output => output.getByTestId("actual-board"));
  const visualizer = operator.getByRole("combobox", { name: "Visualizer", exact: true });
  const connect = operator.getByRole("button", { name: "Connect audio input", exact: true });
  const disconnect = operator.getByRole("button", { name: "Disconnect audio", exact: true });
  const assertTheme = (theme: string) =>
    Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-theme", theme)));
  const assertAudio = (mode: "active" | "ambient") =>
    Promise.all(canvases.map(canvas => expect(canvas).toHaveAttribute("data-audio", mode)));
  const navigation = () => Promise.all([
    operator.goto(`${app.base}/operator`), viewer.goto(`${app.base}/programme`),
  ]);

  try {
    // Replace device capture with an actual audio graph. The app still samples and relays it.
    await operator.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          const audio = new AudioContext();
          const destination = audio.createMediaStreamDestination();
          const tone = audio.createOscillator();
          const gain = audio.createGain();
          tone.frequency.value = 130.81;
          gain.gain.value = 0.45;
          tone.connect(gain).connect(destination);
          tone.start();
          await audio.resume();
          return destination.stream;
        },
      });
    });
    await navigation();
    await operator.getByRole("combobox", { name: "Championship game" }).selectOption(app.game.id);
    await operator.getByRole("button", { name: "Take Game 1 to programme" }).click();
    await expect(operator.locator("#command-status")).toHaveText("Selected game on programme.");
    await app.tick(0);
    app.score(["e4", "e5"]);
    const live = (await app.tick(1000)).live!;
    await Promise.all(boards.map(async board => {
      await expect(board).toHaveAttribute("data-fen", app.board.fen());
      await board.evaluate(el => el.setAttribute("data-test-original-board", ""));
    }));

    await operator.getByRole("button", { name: "Meridian", exact: true }).click();
    await assertTheme("meridian");
    await Promise.all(canvases.map(canvas => expect(canvas).toBeVisible()));
    await expect(visualizer).toBeHidden();

    await operator.getByRole("button", { name: "Pulse", exact: true }).click();
    await assertTheme("pulse");
    await expect(visualizer).toHaveValue("spectrum");
    await assertAudio("ambient");
    await visualizer.selectOption("waveform");
    await Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-visualization", "waveform")));

    await Promise.all([
      operator.waitForRequest(request => {
        if (request.method() !== "POST" || !request.url().endsWith("/api/operator/music")) return false;
        const { frame } = request.postDataJSON() as { frame: MusicFrame | null };
        return frame !== null && frame.level > 0.1 && frame.bands.some(band => band > 0.1);
      }),
      connect.click(),
    ]);
    await assertAudio("active");
    await Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-instance", live.scene.instance)));
    await Promise.all(boards.map(board => expect(board).toHaveAttribute("data-test-original-board", "")));

    await disconnect.click();
    await assertAudio("ambient");
    await viewer.emulateMedia({ reducedMotion: "reduce" });
    await expect(canvases[1]).toBeHidden();
    await viewer.emulateMedia({ reducedMotion: "no-preference" });
    await expect(canvases[1]).toBeVisible();

    await app.restart();
    await navigation();
    await assertTheme("pulse");
    await expect(visualizer).toHaveValue("waveform");
    await assertAudio("ambient");
  } finally {
    await Promise.all([operator, viewer].map(page => page.close()));
    await app.close();
  }
});
