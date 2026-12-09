import { fork, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.js";
import { resolve } from "node:path";

// Both production launch sites share this pool and the persisted local owner.
export class LegacyStockfish {
  private admitting: boolean;
  private children = new Map<ChildProcess, Promise<void>>();
  constructor(admitting = true, private readonly store?: Store) { this.admitting = admitting; }

  launch() {
    if (!this.admitting || (this.store && this.store.localExecution().owner !== "legacy")) return;
    const args = this.store && this.store.path !== ":memory:" ? [resolve(this.store.path)] : [];
    const child = fork(resolve("scripts/variation-scores.cjs"), args, {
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

  reopen() {
    if (this.count || this.store?.localExecution().owner !== "legacy") throw Error("LEGACY_NOT_RELEASED");
    this.admitting = true;
  }

  // A child may outlive its director. Every guarded child holds a read transaction before
  // loading WASM, then verifies the durable owner. An exclusive transaction proves they left.
  verifyDrained() {
    if (this.count || this.store?.localExecution().owner !== "none") throw Error("LEGACY_NOT_RELEASED");
    if (this.store.path === ":memory:") return;
    const barrier = new DatabaseSync(resolve(this.store.path) + ".legacy-lock");
    try { barrier.exec("BEGIN EXCLUSIVE; COMMIT"); } finally { barrier.close(); }
  }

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
