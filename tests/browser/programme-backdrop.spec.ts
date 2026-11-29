import { expect, test, type Locator } from "@playwright/test";
import type { MusicFrame } from "../../src/shared/themes.js";
import { rehearsal } from "../support/unattended.js";

test("motion themes, music and visualizer tuning update the preview and independent programme", async ({ browser }) => {
  const app = await rehearsal(0, "pgn");
  const operator = await browser.newPage();
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const preview = operator.frameLocator('iframe[title="Programme preview"]').getByTestId("programme");
  const outputs = [preview, viewer.getByTestId("programme")];
  const canvases = outputs.map(output => output.locator("canvas.programme-backdrop"));
  const boards = outputs.map(output => output.getByTestId("actual-board"));
  const visualizer = operator.getByRole("combobox", { name: "Visualizer", exact: true });
  const palette = operator.getByRole("combobox", { name: "Colour palette", exact: true });
  const sensitivity = operator.getByRole("slider", { name: "Sensitivity", exact: true });
  const dynamism = operator.getByRole("slider", { name: "Dynamism", exact: true });
  const assertTuning = (sensitivity: number, dynamism: number) =>
    expect.poll(async () => (await app.snapshot()).musicTuning).toEqual({ sensitivity, dynamism });
  const orbitMetric = (name: "Radius" | "Speed") => canvases[1].evaluate((canvas, name) =>
    Number((canvas as HTMLCanvasElement).dataset[`testOrbit${name}`]), name);
  const connect = operator.getByRole("button", { name: "Connect audio input", exact: true });
  const disconnect = operator.getByRole("button", { name: "Disconnect audio", exact: true });
  const assertTheme = (theme: string) =>
    Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-theme", theme)));
  const assertPalette = (value: string) =>
    Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-pulse-palette", value)));
  const boardColour = (board: Locator) => board.locator("#actual-graphite > rect").first().evaluate(el => getComputedStyle(el).fill);
  const orbitColour = () => canvases[1].getAttribute("data-test-orbit-colour");
  const assertNewOrbitColour = (...previous: (string | null)[]) => expect.poll(async () => {
    const colour = await orbitColour();
    return !!colour && !previous.includes(colour);
  }).toBe(true);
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
    await viewer.addInitScript(() => {
      const ellipse = CanvasRenderingContext2D.prototype.ellipse;
      let previous: { time: number; angle: number } | undefined;
      CanvasRenderingContext2D.prototype.ellipse = function (...args) {
        const [, , radius, , , angle] = args;
        if (this.canvas.classList.contains("programme-backdrop") && radius >= 123 && radius <= 146) {
          // Orbit's second ring uses the frequency band containing the test tone.
          const time = performance.now();
          this.canvas.dataset.testOrbitRadius = String(radius);
          this.canvas.dataset.testOrbitColour = String(this.strokeStyle);
          if (previous && time - previous.time >= 20) {
            const delta = angle - previous.angle;
            const arc = Math.atan2(Math.sin(delta), Math.cos(delta));
            this.canvas.dataset.testOrbitSpeed = String(arc * 1000 / (time - previous.time));
          }
          previous = { time, angle };
        }
        return ellipse.call(this, ...args);
      };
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
    await expect(palette).toBeHidden();
    await Promise.all(outputs.map(output => expect(output).not.toHaveAttribute("data-pulse-palette", /.+/)));

    await operator.getByRole("button", { name: "Pulse", exact: true }).click();
    await assertTheme("pulse");
    await expect(visualizer).toHaveValue("spectrum");
    await expect(palette).toHaveValue("cobalt-rose");
    await assertPalette("cobalt-rose");
    await expect(sensitivity).toHaveValue("100");
    await expect(dynamism).toHaveValue("100");
    await assertTuning(100, 100);
    await assertAudio("ambient");
    await visualizer.selectOption("orbit");
    await Promise.all(outputs.map(output => expect(output).toHaveAttribute("data-visualization", "orbit")));

    await Promise.all([
      operator.waitForRequest(request => {
        if (request.method() !== "POST" || !request.url().endsWith("/api/operator/music")) return false;
        const { frame } = request.postDataJSON() as { frame: MusicFrame | null };
        return frame !== null && frame.level > 0.1 && frame.bands.some(band => band > 0.1);
      }),
      connect.click(),
    ]);
    await assertAudio("active");
    await expect.poll(() => orbitMetric("Radius")).toBeGreaterThan(139);

    await sensitivity.press("Home");
    await assertTuning(25, 100);
    await expect.poll(() => orbitMetric("Radius")).toBeLessThan(130);
    await sensitivity.press("End");
    await assertTuning(250, 100);
    await expect.poll(() => orbitMetric("Radius")).toBeGreaterThan(139);

    await dynamism.press("Home");
    await assertTuning(250, 25);
    await expect.poll(() => orbitMetric("Speed")).toBeLessThan(0.08);
    await dynamism.press("End");
    await assertTuning(250, 200);
    await expect.poll(() => orbitMetric("Speed")).toBeGreaterThan(0.20);

    const originalBoard = await boardColour(boards[1]);
    const originalOrbit = await orbitColour();
    expect(originalBoard).toBe("rgb(74, 95, 142)");
    expect(originalOrbit).toBe("rgba(163, 186, 255, 0.42)");
    const phase = (await app.snapshot()).pulsePhase;
    await palette.selectOption("graphite");
    await assertPalette("graphite");
    const graphiteBoard = await boardColour(boards[1]);
    expect(graphiteBoard).not.toBe(originalBoard);
    expect(await boardColour(boards[0])).toBe(graphiteBoard);
    await assertNewOrbitColour(originalOrbit);
    const graphiteOrbit = await orbitColour();

    await palette.selectOption("ember");
    await assertPalette("ember");
    const emberBoard = await boardColour(boards[1]);
    expect(emberBoard).not.toBe(graphiteBoard);
    expect(emberBoard).not.toBe(originalBoard);
    expect(await boardColour(boards[0])).toBe(emberBoard);
    await assertNewOrbitColour(graphiteOrbit, originalOrbit);

    await palette.selectOption("cobalt-rose");
    await assertPalette("cobalt-rose");
    expect(await boardColour(boards[1])).toBe(originalBoard);
    await expect.poll(orbitColour).toBe(originalOrbit);
    await palette.selectOption("graphite");
    await assertPalette("graphite");
    await expect(visualizer).toHaveValue("orbit");
    await assertTuning(250, 200);
    expect((await app.snapshot()).pulsePhase).toEqual(phase);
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
    await assertPalette("graphite");
    await expect(palette).toHaveValue("graphite");
    await expect(visualizer).toHaveValue("orbit");
    await expect(sensitivity).toHaveValue("250");
    await expect(dynamism).toHaveValue("200");
    await assertTuning(250, 200);
    await assertAudio("ambient");

    await operator.getByRole("button", { name: "Reset tuning", exact: true }).click();
    await assertTuning(100, 100);
    await assertPalette("graphite");
    await expect(sensitivity).toHaveValue("100");
    await expect(dynamism).toHaveValue("100");
  } finally {
    await Promise.all([operator, viewer].map(page => page.close()));
    await app.close();
  }
});

test("Pulse animation stays in phase when a programme window opens, rotates or refreshes", async ({ browser }) => {
  const app = await rehearsal(0, "pgn");
  const operator = await browser.newPage();
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const preview = operator.frameLocator('iframe[title="Programme preview"]').locator("canvas.programme-backdrop");
  const programme = viewer.locator("canvas.programme-backdrop");
  const slowSpeed = 0.15 * 0.25;
  const wrapAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
  const sample = (canvas: Locator) => canvas.evaluate(el => {
    const { testOrbitAngle, testOrbitAt, testOrbitSpeed } = (el as HTMLCanvasElement).dataset;
    return { angle: Number(testOrbitAngle), at: Number(testOrbitAt), speed: Number(testOrbitSpeed) };
  });
  const assertSharedPhase = () => expect.poll(async () => {
    const [a, b] = await Promise.all([sample(preview), sample(programme)]);
    const projectedAngle = a.angle + (b.at - a.at) * slowSpeed / 1000;
    return Math.abs(wrapAngle(projectedAngle - b.angle));
  }).toBeLessThan(0.03);

  try {
    function observeOrbit() {
      const ellipse = CanvasRenderingContext2D.prototype.ellipse;
      CanvasRenderingContext2D.prototype.ellipse = function (...args) {
        // The first Orbit ring has a fixed radius when no audio source is connected.
        if (this.canvas.classList.contains("programme-backdrop") && args[2] === 94) {
          const { dataset } = this.canvas;
          const now = Date.now();
          const previous = Number(dataset.testOrbitAt);
          if (now - previous >= 20) {
            const delta = args[5] - Number(dataset.testOrbitAngle);
            dataset.testOrbitSpeed = String(Math.atan2(Math.sin(delta), Math.cos(delta)) * 1000 / (now - previous));
          }
          dataset.testOrbitAngle = String(args[5]);
          dataset.testOrbitAt = String(now);
        }
        return ellipse.call(this, ...args);
      };
    }
    await Promise.all([operator.addInitScript(observeOrbit), viewer.addInitScript(observeOrbit)]);
    await operator.goto(`${app.base}/operator`);
    await operator.getByRole("button", { name: "Pulse", exact: true }).click();
    await operator.getByRole("combobox", { name: "Visualizer", exact: true }).selectOption("orbit");
    await expect(preview).toHaveAttribute("data-test-orbit-angle", /\d/);
    const before = await sample(preview);

    await operator.getByRole("slider", { name: "Dynamism", exact: true }).press("Home");
    await expect(operator.locator("#command-status")).toHaveText("Visualizer tuning updated.");
    await expect.poll(async () => (await sample(preview)).speed).toBeCloseTo(slowSpeed, 2);
    const after = await sample(preview);
    const elapsed = (after.at - before.at) / 1000;
    const change = wrapAngle(after.angle - before.angle);
    expect(change).toBeGreaterThanOrEqual(elapsed * slowSpeed - 0.02);
    expect(change).toBeLessThanOrEqual(elapsed * 0.15 + 0.02);

    // Wait for enough slow motion to distinguish a shared phase from a fresh wall-clock phase.
    await expect.poll(async () => wrapAngle((await sample(preview)).angle - after.angle)).toBeGreaterThan(0.05);
    await viewer.goto(`${app.base}/programme`);
    await expect(programme).toHaveAttribute("data-test-orbit-angle", /\d/);
    await expect(programme).toHaveAttribute("width", "960");
    await assertSharedPhase();

    await viewer.setViewportSize({ width: 720, height: 1280 });
    await expect(programme).toHaveAttribute("width", "540");
    await expect(programme).toHaveAttribute("height", "960");
    await expect(preview).toHaveAttribute("width", "960");
    await expect(preview).toHaveAttribute("height", "540");
    await assertSharedPhase();

    await viewer.reload();
    await expect(programme).toHaveAttribute("data-test-orbit-angle", /\d/);
    await assertSharedPhase();

    const beforeRestart = await sample(programme);
    await app.restart();
    await viewer.reload();
    await expect(programme).toHaveAttribute("data-test-orbit-angle", /\d/);
    const afterRestart = await sample(programme);
    const projected = beforeRestart.angle + (afterRestart.at - beforeRestart.at) * slowSpeed / 1000;
    expect(Math.abs(wrapAngle(projected - afterRestart.angle))).toBeLessThan(0.03);
  } finally {
    await Promise.all([operator.close(), viewer.close()]);
    await app.close();
  }
});
