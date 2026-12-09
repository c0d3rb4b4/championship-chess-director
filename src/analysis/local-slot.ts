import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { NativeEngine, type EngineEvent } from "./engine.js";
import { LocalQueue, type Demand } from "./local-queue.js";
import type { Installation } from "./contracts.js";

// The queue and actor are worker-owned. Reads never dispatch. A monotonic timer enforces deadlines
// even when Stockfish is silent. After bestmove, re-select using the final charged time and nodes.
export class LocalSlot {
  private readonly queue: LocalQueue;
  private readonly engine: NativeEngine;
  private readonly timer: NodeJS.Timeout;
  private closing = false;
  constructor(node: Installation, launch: () => ChildProcessWithoutNullStreams, emit: (event: EngineEvent) => void,
      private readonly now = () => performance.now()) {
    this.queue = new LocalQueue(node);
    this.engine = new NativeEngine(node, launch, event => {
      this.queue.observe(event, this.now());
      emit(event);
      if (event.kind === "end") queueMicrotask(() => this.tick());
    });
    this.timer = setInterval(() => this.tick(), 50);
    this.timer.unref();
  }
  replace(demands: Demand[], mode: "running" | "paused" | "idle") {
    if (this.closing) throw Error("Slot closed");
    this.queue.replace(demands, mode, this.now());
    this.tick();
  }
  read(id: string) { return this.queue.read(id, this.now()); }
  private tick() { if (!this.closing) this.engine.request(this.queue.select(this.now())); }
  close() {
    this.closing = true;
    clearInterval(this.timer);
    return this.engine.close();
  }
}
