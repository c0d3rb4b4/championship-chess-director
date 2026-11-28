import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { BoardFrame, Scene } from "../shared/types.js";

export class VariationScores {
  private instance?: string | BoardFrame[];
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
    return this.forFrames(scene.instance, scene.frames, scene.frameIndex ?? 0);
  }
  forFrames(instance: string | BoardFrame[], frames: BoardFrame[], index: number) {
    if (this.instance !== instance) {
      this.stop();
      this.instance = instance;
      const worker = fork(resolve("scripts/variation-scores.cjs"), [], { execArgv: [], stdio: ["ignore","ignore","ignore","ipc"] });
      this.process = worker;
      worker.on("error", () => { /* Missing evaluation leaves the display pending. */ });
      worker.on("message", ({ ply, score }: { ply: number; score?: string }) => {
        if (worker === this.process) this.scores[(index + ply) % frames.length] = score;
      });
      worker.send([...frames.slice(index), ...frames.slice(0, index)].map(frame => frame.fen));
    }
    return this.scores[index];
  }
}
