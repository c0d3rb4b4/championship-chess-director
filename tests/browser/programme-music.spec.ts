import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { musicServer, tone } from "../support/music-folder.js";

test("folder playback drives Pulse, announces each track for ten seconds and wraps on both outputs", async ({ browser }, info) => {
  const app = await musicServer();
  const context = await browser.newContext();
  try {
    await writeFile(join(app.directory, "01 Midnight.wav"), tone(15, 220));
    await writeFile(join(app.directory, "02 Daybreak.wav"), tone(3, 440));
    const response = await context.request.post(app.base + "/api/operator/command", {
      data: { command: "set-theme", value: "pulse", id: "fixture-pulse", selectionEpoch: 1 },
    });
    expect(response.ok()).toBe(true);
    // Observe real audio samples and graph routing while Chromium decodes the WAVs.
    await context.addInitScript(() => {
      const read = AnalyserNode.prototype.getByteFrequencyData;
      AnalyserNode.prototype.getByteFrequencyData = function(bins) {
        read.call(this, bins);
        if (bins.some(n => n > 64)) document.body.dataset.heard = "yes";
      };
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function(this: AudioNode, ...args: Parameters<typeof connect>) {
        if (args[0] instanceof AudioDestinationNode) document.body.dataset.musicOutput = "connected";
        return Reflect.apply(connect, this, args);
      } as typeof connect;
    });
    const landscape = await context.newPage();
    const portrait = await context.newPage();
    await portrait.addInitScript(() => {
      let unlocked = false;
      document.addEventListener("click", event => {
        if (event.isTrusted) unlocked = true;
      }, { capture: true });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function() {
        if (!unlocked)
          return Promise.reject(new DOMException("Gesture required", "NotAllowedError"));
        return play.call(this);
      };
    });
    await portrait.setViewportSize({ width: 720, height: 1280 });
    for (const [page, route] of [[landscape, "/programme"], [portrait, "/programmevertical"]] as const) {
      await page.goto(app.base + route);
      const enable = page.getByRole("button", { name: "Play music" });
      await expect(page.locator(".music-bubble:visible, .music-enable:visible")).toHaveCount(1);
      if (page === portrait) {
        await expect(enable).toBeVisible();
        await expect(page.locator(".music-bubble")).toBeHidden();
      }
      if (await enable.isVisible()) await enable.click();
      await expect(page.locator(".music-bubble")).toHaveText("Now playing 01 Midnight");
      await expect(page.locator("body")).toHaveAttribute("data-heard", "yes");
      await expect(page.locator("body")).toHaveAttribute("data-music-output", "connected");
      await expect(page.locator(".programme-backdrop")).toHaveAttribute("data-audio", "active");
      const filename = route.slice(1) + "-now-playing.png";
      const chip = await page.locator(".music-bubble").boundingBox();
      const stage = await page.getByTestId("programme").boundingBox();
      expect(chip && stage).toBeTruthy();
      expect(Math.abs(chip!.x + chip!.width / 2 - stage!.x - stage!.width / 2)).toBeLessThan(2);
      const path = info.outputPath(filename);
      await page.screenshot({ path, animations: "disabled" });
      await info.attach(filename, { path, contentType: "image/png" });
    }
    const operator = await context.newPage();
    await operator.goto(app.base + "/operator");
    await operator.getByRole("heading", { name: "Programme preview" }).click();
    const preview = operator.frameLocator('iframe[title="Programme preview"]');
    await expect(preview.locator("body")).toHaveAttribute("data-heard", "yes");
    await expect(preview.locator("body")).not.toHaveAttribute("data-music-output", "connected");
    await operator.close();

    for (const page of [landscape, portrait])
      await expect(page.locator(".music-bubble")).toBeHidden({ timeout: 11_000 });
    for (const title of ["02 Daybreak", "01 Midnight"]) {
      for (const page of [landscape, portrait]) {
        await expect(page.locator(".music-bubble")).toBeVisible({ timeout: 6500 });
        await expect(page.locator(".music-bubble strong")).toHaveText(title);
      }
    }
  } finally {
    await context.close();
    await app.close();
  }
});

test("unsupported tracks and media errors preserve the shared clock across programme windows", async ({ browser }) => {
  const app = await musicServer();
  const context = await browser.newContext();
  try {
    await writeFile(join(app.directory, "Opening.wav"), tone(4, 220));
    await writeFile(join(app.directory, "Theme.wav"), tone(4, 440));
    const [reference, limited, interrupted] = await Promise.all(Array.from({ length: 3 }, () => context.newPage()));
    // Distinguish the two PCM tracks by MIME alias to model one browser lacking
    // a codec. All three windows receive exactly the same manifest.
    let start!: () => void;
    const ready = new Promise<void>(ok => { start = ok; });
    await context.route("**/api/music", async route => {
      await ready;
      const response = await route.fetch();
      const playlist = await response.json();
      playlist.tracks[0].type = "audio/x-wav";
      await route.fulfill({ json: playlist });
    });
    for (const page of [reference, limited, interrupted]) {
      await page.addInitScript(lacksCodec => {
        const canPlay = HTMLMediaElement.prototype.canPlayType;
        HTMLMediaElement.prototype.canPlayType = function(type) {
          if (type === "audio/x-wav") return lacksCodec ? "" : "probably";
          return canPlay.call(this, type);
        };
        const create = AudioContext.prototype.createMediaElementSource;
        AudioContext.prototype.createMediaElementSource = function(audio) {
          // Sample the element used by the real player at the time of each assertion.
          Object.defineProperty(window, "musicOffset", { get: () => audio.currentTime });
          return create.call(this, audio);
        };
      }, page === limited);
    }
    let openingRequests = 0;
    await interrupted.route("**/music/Opening.wav", route =>
      ++openingRequests === 1 ? route.fulfill({ status: 503 }) : route.continue());
    await Promise.all([reference, limited, interrupted].map(async page => {
      await page.goto(app.base + "/programme");
      await page.getByTestId("programme").click();
    }));
    start();
    const bubble = (page: typeof reference) => page.locator(".music-bubble");
    await expect(bubble(reference)).toContainText("Opening");
    await expect.poll(() => openingRequests).toBe(1);
    for (const page of [limited, interrupted]) await expect(bubble(page)).toBeHidden();

    for (const page of [reference, limited, interrupted]) await expect(bubble(page)).toContainText("Theme");
    await expect.poll(async () => {
      const positions = await Promise.all([reference, limited, interrupted].map(page =>
        page.evaluate(() => Reflect.get(window, "musicOffset") as number)));
      return Math.max(...positions) - Math.min(...positions);
    }).toBeLessThan(0.5);

    await expect(bubble(reference)).toContainText("Opening");
    await expect(bubble(interrupted)).toContainText("Opening");
    await expect(bubble(limited)).toBeHidden();
    expect(openingRequests).toBeGreaterThanOrEqual(2);
  } finally {
    await context.close();
    await app.close();
  }
});
