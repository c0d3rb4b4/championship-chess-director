import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";

for (const width of [360, 1440])
  test(`shadow analysis control at ${width}px @review-captures`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    let enabled = true,
      revision = 4;
    await page.route("**/api/operator", async (route) => {
      const r = await route.fetch();
      const d = await r.json();
      await route.fulfill({
        response: r,
        json: {
          ...d,
          analysisShadow: {
            version: 1,
            configured: true,
            enabled,
            revision,
            publication: "shadow",
            localExecutionOwner: "native",
            releasedAlternatives: enabled ? {iterationCompletion:"unknown",profile:"two-line",search:"cached-search",rows:[
              {rank:1,depth:24,pv:["e7e5"],whiteScore:{unit:"cp",bound:"exact",value:12}},
              {rank:2,depth:24,pv:["c7c5"],whiteScore:{unit:"cp",bound:"exact",value:20}}]} : undefined,
            releasedLocalScores: enabled ? [{purpose:"variation",frame:1,depth:22,score:{unit:"cp",value:-17}}] : [],
            releasedSample: enabled ? {depth:31,score:{unit:"cp",value:42,bound:"exact"}} : undefined,
            deep: enabled
              ? {
                  state: "recording",
                  path: 1,
                  cursor: "1874",
                  engine: {
                    phase: "searching",
                    depth: 23,
                    threads: 2,
                    hashMiB: 256,
                    nodes: "41200",
                    sampledAt: Date.now(),
                  },
                }
              : { state: "disabled" },
          },
        },
      });
    });
    await page.route("**/api/operator/command", async (route) => {
      const d = route.request().postDataJSON();
      expect(d.command).toBe("set-analysis-shadow");
      expect(d.value).toBe(false);
      expect(d.revision).toBe(4);
      enabled = false;
      revision++;
      await route.fulfill({ json: { duplicate: false } });
    });
    await page.goto("/operator");
    const panel = page.getByRole("region", { name: "Native Stockfish analysis" });
    await expect(panel).toContainText("Connected · alternate route");
    await expect(panel).toContainText("Searching · depth 23");
    await expect(panel).toContainText("1874");
    await expect(panel).toContainText("Observed set · completion unknown");
    await expect(panel).toContainText("1. e7e5 · White +0.12 · cached depth 24");
    await expect(panel).toContainText("2. c7c5 · White +0.20 · cached depth 24");
    await expect(panel).toContainText("Cached · White +0.42 · depth 31");
    await expect(panel).toContainText("Variation ply 1 · White -0.17 · cached depth 22");
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    await mkdir("test-results/analysis-shadow", { recursive: true });
    await panel.screenshot({ path: `test-results/analysis-shadow/operator-${width}.png` });
    await testInfo.attach("shadow-panel", {
      path: `test-results/analysis-shadow/operator-${width}.png`,
      contentType: "image/png",
    });
    await panel.getByRole("button", { name: "Disable shadow analysis" }).click();
    await expect(panel).toContainText("No eligible scene score");
    await expect(panel).toContainText("No eligible alternatives");
    await expect(panel.getByRole("button", { name: "Enable shadow analysis" })).toBeEnabled();
  });
