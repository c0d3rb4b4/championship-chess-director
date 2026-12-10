import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { digest } from "../../src/analysis/contracts.js";
import { projectionId } from "../../src/analysis/director/projection.js";
import { validatedTarget, type RawTarget } from "../../src/analysis/director/shadow.js";
import { ShadowAnalysis } from "../../src/server/shadow-analysis.js";
import { rehearsal } from "../support/unattended.js";

test("native live results share eligibility, provenance and invalidation in all programme views", {tag: "@review-captures"}, async ({ browser }) => {
  class Fixture extends ShadowAnalysis {
    raw?: Exclude<RawTarget, string>;
    override enable(enabled: boolean) {
      this.source = enabled ? {worker: "worker", journal: "journal", profile: "profile"} : undefined;
      this.projectionReady = enabled;
    }
    override set(target: RawTarget) { if (typeof target !== "string") this.raw = target; }
  }
  const shadow = new Fixture("unused");
  const app = await rehearsal(1000, "pgn", 1, undefined, undefined, shadow, {operatorLiveProviderControl: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  try {
    await app.command({command: "select-game", gameId: app.game.id, selectionEpoch: 0});
    await app.tick(0);
    await app.command({command: "set-analysis-shadow", value: true, revision: 0, selectionEpoch: 1});
    const policy = {command: "set-live-provider", value: "local-only", selectionEpoch: 1, revision: 0};
    expect((await app.command(policy)).ok).toBe(true);
    expect((await app.command({...policy, value: "local-first"})).status).toBe(409);
    const raw = shadow.raw!;
    const target = validatedTarget(raw);
    if (typeof target === "string") throw Error("Expected an active released position");
    const binding = target.binding, source = shadow.source!;
    const sample = {...source, id: projectionId(source.worker, source.journal, "8", binding, source.profile),
      seq: "8", binding, firstReceipt: raw.eligible - 900, eligibleAt: raw.eligible + 100,
      witness: digest([raw.startFen,raw.moves,raw.fen]), generation: "fixture", search: "original",
      row: {rank: 1, depth: 21, pv: ["e7e5"], whiteScore: {unit: "cp", bound: "exact", value: 32} as const}};
    expect(shadow.receiveProjection?.(sample)).toBeUndefined();
    expect((await app.tick(1099)).liveStockfish).toBeNull();
    await app.tick(1100);
    expect(shadow.receiveProjection?.(sample)).toBe("accepted");
    const live = await app.tick(13000);
    expect(live.liveStockfish?.native?.depth).toBe(21);
    expect(live.analysis?.sesse).toBeUndefined();
    expect(live.live?.panel).toBe("comparison");

    const landscape = await context.newPage(), portrait = await context.newPage(), operator = await context.newPage();
    await landscape.setViewportSize({width: 1280, height: 720});
    await portrait.setViewportSize({width: 360, height: 640});
    await Promise.all([landscape.goto(app.base + "/programme"), portrait.goto(app.base + "/programmevertical"),
      operator.goto(app.base + "/operator")]);
    const views = [landscape, portrait, operator.frameLocator("iframe")];
    for (const view of views) {
      const header = view.locator(".engine-sheet.sesse header");
      await expect(header.getByRole("heading")).toHaveText("Local Stockfish");
      await expect(header.locator("p")).toHaveText("Deep · depth 21 · Cached");
    }
    const evidence = "test-results/provider-screenshots/native-live";
    await mkdir(evidence, {recursive: true});
    await Promise.all([landscape.screenshot({path: evidence + "/wide.png"}), portrait.screenshot({path: evidence + "/portrait.png"})]);

    await app.command({command: "hold", selectionEpoch: 1});
    for (const view of views) await expect(view.locator(".engine-sheet.sesse")).toHaveCount(0);
    await app.command({command: "resume", selectionEpoch: 1});
    app.score(["d4"]);
    expect((await app.tick(13100)).liveStockfish?.native?.search).toBe("original");
    expect((await app.tick(14200)).liveStockfish).toBeNull();
  } finally {
    await context.close();
    await app.close();
  }
});
