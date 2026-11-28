import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { Scene } from "../shared/types.js";

export class VariationScores {
  private instance?: string;
  private process?: ChildProcess;
  private scores: (string | undefined)[] = [];
  stop() {
    this.process?.kill();
    this.process = undefined;
    this.instance = undefined;
    this.scores = [];
  }
  at(scene?: Scene) {
    if (scene?.kind !== "spotlight" || !scene.frames?.length) {
      if (this.instance) this.stop();
      return;
    }
    if (this.instance !== scene.instance) {
      this.stop();
      this.instance = scene.instance;
      const worker = fork(resolve("scripts/variation-scores.cjs"), [], { execArgv: [], stdio: ["ignore","ignore","ignore","ipc"] });
      this.process = worker;
      worker.on("error", () => { /* Missing evaluation leaves the display pending. */ });
      worker.on("message", ({ ply, score }: { ply: number; score?: string }) => {
        if (worker === this.process) this.scores[ply] = score;
      });
      worker.send(scene.frames.map(frame => frame.fen));
    }
    return this.scores[scene.frameIndex ?? 0];
  }
}
