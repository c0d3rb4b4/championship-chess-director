import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";

// All embedded searches in this director process enter here. A future persisted owner change must
// fence admission first and observe close for every child, including ones already sent SIGTERM.
export class LegacyStockfish {
  private admitting: boolean;
  private children = new Map<ChildProcess, Promise<void>>();
  constructor(admitting = true) { this.admitting = admitting; }

  launch() {
    if (!this.admitting) return;
    const child = fork(resolve("scripts/variation-scores.cjs"), [], {
      execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const closed = new Promise<void>(resolve => child.once("close", () => {
      this.children.delete(child);
      resolve();
    }));
    this.children.set(child, closed);
    return child;
  }

  get count() { return this.children.size; }

  async drain() {
    this.admitting = false;
    const pending = [...this.children];
    if (!pending.length) return;
    for (const [child] of pending) child.kill("SIGTERM");
    const kill = setTimeout(() => {
      for (const [child] of pending) if (this.children.has(child)) child.kill("SIGKILL");
    }, 2000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(pending.map(([, closed]) => closed)), new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(Error("Legacy Stockfish children have not closed")), 5000);
      })]);
    } finally { clearTimeout(kill); clearTimeout(deadline); }
  }
}

export const legacyStockfish = new LegacyStockfish();
