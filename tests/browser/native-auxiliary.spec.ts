import { expect, test } from "@playwright/test";
import { Chess } from "chess.js";
import { mkdir } from "node:fs/promises";
import { demandRows, type LocalNeeds } from "../../src/analysis/director/local-needs.js";
import { readPermits } from "../../src/analysis/director/read-permits.js";
import { scalarTargets, sceneProjectionId } from "../../src/analysis/director/scene-projection.js";
import { loadCatalogue } from "../../src/server/catalogue.js";
import { ShadowAnalysis } from "../../src/server/shadow-analysis.js";
import { Store } from "../../src/server/store.js";
import { rehearsal } from "../support/unattended.js";

for (const scene of ["candidate", "variation", "replay"] as const) {
  test(`released native ${scene} reaches wide, portrait and operator preview`, {tag: "@review-captures"}, async ({ browser }) => {
    const shadow = new class extends ShadowAnalysis { override enable() {} }("unused");
    let needs: LocalNeeds = {live: "idle"};
    let permits: ReturnType<typeof readPermits>["scenes"] = [];
    const catalogue = loadCatalogue();
    const app = await rehearsal(0, scene === "replay" ? "pgn" : "both", 1, undefined, catalogue, shadow, {
      publishLocalAuxiliary: true,
      localRunner: {set: input => {needs = input; shadow.setNeeds(input);}, readPermits: () => permits},
    });
    const store = new Store(app.dbPath);
    const context = await browser.newContext({reducedMotion: "reduce"});
    try {
      const owner = store.beginLocalTransfer(0, "native", "worker", "journal");
      store.bindLocalBoot(owner.revision, "boot");
      store.finishLocalTransfer(owner.revision, "native");
      store.saveShadowEnabled(true);
      shadow.projectionReady = true;

      app.score(["e4"]);
      expect((await app.command({ command: "select-game", gameId: app.game.id, selectionEpoch: 0 })).ok).toBe(true);
      await app.tick(0);
      app.score(["e4", "e5"], scene === "replay" ? "1-0" : "*");
      await app.tick(1000);
      if (scene !== "replay") {
        app.engine(2); await app.tick(1000);
        app.engine(3001); await app.tick(4000);
        app.engine(6001); await app.tick(7000);
        expect((await app.tick(13000)).live?.panel).toBe("comparison");
        if (scene === "variation") {
          for (const t of [27000, 45000, 65000, 76000]) await app.tick(t);
          const live = (await app.tick(78000)).live;
          expect(live?.scene.kind).toBe("spotlight");
          expect(live?.scene.frameIndex).toBe(1);
        }
      }

      const clock = scene === "variation" ? 78000 : scene === "candidate" ? 13000 : 5000;
      if (scene === "replay") expect((await app.tick(clock)).recap?.replay?.ply).toBe(0);
      const landscape = await context.newPage(), portrait = await context.newPage(), operator = await context.newPage();
      await landscape.setViewportSize({width: 1280, height: 720});
      await portrait.setViewportSize({width: 360, height: 640});
      await Promise.all([landscape.goto(app.base + "/programme"), portrait.goto(app.base + "/programmevertical"),
        operator.goto(app.base + "/operator")]);
      const views = [landscape.getByTestId("programme"), portrait.getByTestId("programme"),
        operator.frameLocator("iframe").getByTestId("programme")];
      const result = scalarTargets(needs).find(target => target.d.purpose === scene &&
        (scene !== "variation" || target.frame === needs.scene?.index));
      expect(result).toBeDefined();
      if (!result) throw Error("Missing scalar target");
      const grant = {ownerRevision: store.localExecution().revision, worker: "worker", journal: "journal", boot: "boot", fence: "1",
        revision: "4", profiles: ["scalar", "multi"]};
      permits = readPermits(demandRows(needs), needs, grant, new Map()).scenes;
      const row = {depth: 16, rank: 1, pv: [new Chess(result.d.position.fen).moves({verbose: true})[0].lan],
        whiteScore: {unit: "cp", bound: "exact", value: -37} as const};
      const item = {id: "", kind: "local-scene-score" as const,
        worker: grant.worker, journal: grant.journal, boot: grant.boot, fence: grant.fence, revision: grant.revision,
        seq: "1", profile: "scalar", dispatch: "dispatch", job: "job", originRevision: "4", originDemands: [result.d.id],
        demand: result.d.id, purpose: scene, scene: result.d.sceneId!, scope: result.scope, archive: result.archive,
        frame: result.frame, move: result.move, binding: result.binding, witness: result.witness, generation: "generation", search: "search",
        firstReceipt: result.binding.authorityEligibleAt, eligibleAt: result.binding.authorityEligibleAt, row};
      item.id = sceneProjectionId(item);
      expect(shadow.receiveProjection?.(item)).toBe("accepted");
      const projected = await app.tick(clock);
      const value = scene === "replay" ? projected.recap?.nativeBoardScore?.score :
        scene === "variation" ? projected.live?.scene.evaluation :
        Object.values(projected.live?.localAnalysis?.candidates ?? {})[0]?.score;
      expect(value).toBe("-0.37");
      const score = (view: typeof views[number]) => {
        if (scene === "variation") return view.locator(".variation-head strong");
        if (scene === "candidate") return view.locator(".local-score[title*='cached']").first();
        return view.getByRole("img", {name: /Local Stockfish · Cached · depth 16/}).locator("b");
      };
      for (const view of views) {
        await expect(score(view)).toHaveText("-0.37");
        if (scene === "variation") await expect(view.locator(".variation-rail header")).toContainText("Local Stockfish · cached · d16");
      }
      const directory = "test-results/provider-screenshots/native-auxiliary";
      await mkdir(directory, {recursive: true});
      await landscape.screenshot({path: `${directory}/${scene}-landscape.png`});
      await portrait.screenshot({path: `${directory}/${scene}-portrait.png`});

      if (scene === "variation") {
        // Deliver the old grant across a frame change. It cannot score the next child.
        const next = await app.tick(clock + 2500);
        expect(next.live?.scene.frameIndex).toBeGreaterThan(1);
        for (const view of views) await expect(score(view)).not.toHaveText("-0.37");
      } else {
        permits = [];
        await app.tick(clock);
        for (const view of views) await expect(score(view)).toHaveCount(0);
      }
    } finally {
      await context.close();
      store.close();
      await app.close();
    }
  });
}
