import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { digest, installation, profileId, searchLimit, type Installation, type Search } from "./contracts.js";
import { CandidateSets, parseInfo, type Info, type ObservedSet } from "./observations.js";

export async function approvedEngine(path: string, node: Installation) {
  if (installation(node).architecture !== process.arch) throw Error("Engine architecture does not match the worker");
  if (!isAbsolute(path)) throw Error("Configure an absolute, immutable Stockfish executable");
  const binary = await realpath(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  if (hash.digest("hex") !== node.binarySha256) throw Error("Stockfish binary digest mismatch");
  return () => spawn(binary, [], { stdio: "pipe", cwd: "/" });
}

type Phase = "off" | "uci" | "ready" | "idle" | "searching" | "stopping" | "quitting" | "backoff" | "failed";
export interface Segment {
  engineGeneration: string; searchId: string; jobId: string; binding: string;
  positionKey: string; analysisProfileId: string; multiPv: number;
}
export type EngineEvent =
  | { kind: "capabilities"; engineGeneration: string; engineName: string; options: Record<string, string> }
  | { kind: "start"; segment: Segment }
  | { kind: "line"; segment: Segment; raw: string; info?: Info; coherentObservedSet?: ObservedSet; diagnostic?: string }
  | { kind: "end"; segment: Segment; reason: "stopped" | "bestmove" | "interrupted" }
  | { kind: "fault"; engineGeneration: string; message: string };
type Desired = Search | "paused" | "idle";
interface Deadlines { uci: number; ready: number; stop: number; quit: number; retry: number }
const defaults: Deadlines = { uci: 10_000, ready: 90_000, stop: 5000, quit: 2000, retry: 1000 };
const supportedBatchBuilds = new Set(["af67e5f96d92cf6a730f89291ea439ba90ca5bf7921e5d740d79ccfc4584bc92"]);

function searchKey(search: Search, profile: string) {
  return digest([search.jobId, search.binding, search.position.positionKey, profile]);
}

export class NativeEngine {
  private desired: Desired = "idle";
  private phase: Phase = "off";
  private child?: ChildProcessWithoutNullStreams;
  private timer?: NodeJS.Timeout;
  private generation = "";
  private options = new Map<string, string>();
  private engineName = "";
  private appliedMultiPv = 0;
  private game?: string;
  private active?: { key: string; segment: Segment; search: Search; sets: CandidateSets };
  private progress?: { lastEmissionMs: number; depth?: number; maxReportedDepth?: number; nodes?: string };
  private finished?: string;
  private failures = 0;
  private closing = false;
  private retry = false;
  private closeWaiters: Array<() => void> = [];

  constructor(private readonly node: Installation, private readonly launch: () => ChildProcessWithoutNullStreams,
      private readonly emit: (event: EngineEvent) => void, private readonly deadlines: Deadlines = defaults,
      private readonly allowGo: (search: Search) => boolean = () => true) {
    this.node = installation(node);
  }

  get status() { return { phase: this.phase, engineGeneration: this.generation, segment: this.active?.segment, progress: this.progress }; }
  get capabilities() { return { name: this.engineName, options: Object.fromEntries(this.options) }; }

  request(desired: Desired) {
    if (this.closing) throw Error("Engine closed");
    if (typeof desired !== "string") {
      profileId(this.node, desired.multiPv, desired.budget);
      const remaining = searchLimit(desired.remaining);
      if (remaining.kind !== desired.budget.kind || (remaining.kind === "budget" && desired.budget.kind === "budget" &&
          (remaining.maxTimeMs > desired.budget.maxTimeMs || (desired.budget.maxNodes !== undefined &&
          (!remaining.maxNodes || BigInt(remaining.maxNodes) > BigInt(desired.budget.maxNodes)))))) throw Error("Invalid remaining budget");
      if (desired.position.terminal) throw Error("Terminal root");
    } else this.finished = undefined;
    this.desired = desired;
    this.drive();
  }

  private alarm(ms: number, fn: () => void) { clearTimeout(this.timer); this.timer = setTimeout(fn, ms); }
  private send(command: string) { this.child!.stdin.write(command + "\n"); }

  private drive() {
    if (this.phase === "backoff" && typeof this.desired === "string") {
      clearTimeout(this.timer);
      this.phase = "off";
    }
    if (this.phase === "failed" || this.phase === "off") {
      if (typeof this.desired !== "string" && this.phase === "off") this.spawnChild();
      else if (this.closing) this.resolveClose();
      return;
    }
    if (this.phase === "quitting" || this.phase === "backoff" || this.phase === "stopping") return;
    const desired = this.desired;
    const profile = typeof desired === "string" ? "" : profileId(this.node, desired.multiPv, desired.budget);
    const key = typeof desired === "string" ? undefined : searchKey(desired, profile);
    if (this.active) {
      if (this.active.key !== key) {
        this.phase = "stopping";
        this.send("stop");
        this.alarm(this.deadlines.stop, () => this.fault("Timed out waiting for bestmove"));
      }
      return;
    }
    if (desired === "idle") { this.terminate(false); return; }
    if (this.phase !== "idle" || desired === "paused" || key === this.finished) return;
    if (this.game !== desired.binding || this.appliedMultiPv !== desired.multiPv) {
      if (this.appliedMultiPv !== desired.multiPv) {
        try { this.spin("MultiPV", desired.multiPv); } catch (error) { this.fault((error as Error).message); return; }
        this.appliedMultiPv = desired.multiPv;
      }
      if (this.game !== desired.binding) { this.send("ucinewgame"); this.game = desired.binding; }
      this.ready();
      return;
    }
    if (!this.allowGo(desired)) return;
    const root = desired.position;
    const segment = { engineGeneration: this.generation, searchId: randomUUID(), jobId: desired.jobId,
      binding: desired.binding, analysisProfileId: profile, positionKey: root.positionKey, multiPv: desired.multiPv };
    this.finished = undefined;
    this.progress = { lastEmissionMs: performance.now() };
    this.active = { key: key!, search: desired, segment, sets: new CandidateSets(Math.min(desired.multiPv,
      root.legalMoves.length), !!this.node.multiPvTranscriptSha256 || supportedBatchBuilds.has(this.node.binarySha256)) };
    this.phase = "searching";
    this.send("position fen " + root.startFen + (root.movesUci.length ? " moves " + root.movesUci.join(" ") : ""));
    const limit = desired.remaining;
    this.send(limit.kind === "infinite" ? "go infinite" : "go movetime " + limit.maxTimeMs +
      (limit.maxNodes ? " nodes " + limit.maxNodes : ""));
    this.emit({ kind: "start", segment });
  }

  private spawnChild() {
    this.generation = randomUUID();
    this.options.clear();
    this.engineName = "";
    this.game = undefined;
    this.appliedMultiPv = 0;
    this.retry = false;
    this.phase = "uci";
    let child: ChildProcessWithoutNullStreams;
    try { child = this.launch(); } catch (error) {
      this.emit({ kind: "fault", engineGeneration: this.generation, message: (error as Error).message });
      this.coldRetry();
      return;
    }
    this.child = child;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child || this.phase === "quitting") return;
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line.length > 65536) { this.fault("Oversized UCI line"); return; }
        try { this.line(line.trimEnd()); } catch (error) { this.fault((error as Error).message); return; }
      }
      if (buffer.length > 65536) this.fault("Unterminated UCI line");
    });
    child.stderr.resume();
    const error = (e: Error) => { if (this.child === child && this.phase !== "quitting") this.fault(e.message); };
    child.on("error", error);
    child.stdin.on("error", error);
    child.once("close", () => {
      if (this.child !== child) return;
      clearTimeout(this.timer);
      const unexpected = this.phase !== "quitting";
      this.child = undefined;
      this.phase = "quitting"; // Exclude reentrant requests until final accounting is complete.
      if (unexpected) this.emit({ kind: "fault", engineGeneration: this.generation, message: "Stockfish exited" });
      if (this.active?.search.budget.kind === "budget") this.finished = this.active.key;
      this.end("interrupted");
      this.phase = "off";
      if ((unexpected || this.retry) && typeof this.desired !== "string") this.coldRetry();
      else this.drive();
    });
    this.send("uci");
    this.alarm(this.deadlines.uci, () => this.fault("Timed out waiting for uciok"));
  }

  private coldRetry() {
    if (++this.failures > 3) { this.phase = "failed"; if (this.closing) this.resolveClose(); return; }
    this.phase = "backoff";
    this.alarm(this.deadlines.retry * 2 ** (this.failures - 1), () => { this.phase = "off"; this.drive(); });
  }

  private spin(name: string, value: number) {
    const option = this.options.get(name)?.match(/^spin default -?\d+ min (-?\d+) max (-?\d+)$/);
    if (!option || value < +option[1] || value > +option[2]) throw Error("Unsupported option " + name);
    this.send("setoption name " + name + " value " + value);
  }

  private ready() {
    this.phase = "ready";
    this.send("isready");
    this.alarm(this.deadlines.ready, () => this.fault("Timed out waiting for readyok"));
  }

  private line(raw: string) {
    if (this.phase === "uci") {
      const option = /^option name (.+?) type (.+)$/.exec(raw);
      if (option) {
        if (this.options.size >= 128 || raw.length > 1024) throw Error("Oversized UCI capability list");
        this.options.set(option[1], option[2]);
      }
      if (raw.startsWith("id name ")) this.engineName = raw.slice(8);
      if (raw === "uciok") {
        if (this.engineName !== this.node.engineName) throw Error("Unexpected engine identity");
        this.spin("Threads", this.node.threads);
        this.spin("Hash", this.node.hashMiB);
        this.spin("Skill Level", 20);
        if (this.options.has("SyzygyProbeLimit")) this.spin("SyzygyProbeLimit", 0);
        for (const [name, setting] of [["UCI_LimitStrength", false], ["UCI_Chess960", false],
            ["Use NNUE", true], ["UCI_ShowWDL", true]] as const) {
          if (this.options.has(name)) {
            if (!this.options.get(name)!.startsWith("check ")) throw Error("Unsupported " + name);
            this.send("setoption name " + name + " value " + setting);
          }
        }
        this.emit({ kind: "capabilities", engineGeneration: this.generation, engineName: this.engineName,
          options: Object.fromEntries(this.options) });
        this.ready();
      }
      return;
    }
    if (this.phase === "ready" && raw === "readyok") {
      clearTimeout(this.timer);
      this.phase = "idle";
      // Drain this stdout chunk before attributing any following bytes to another go.
      queueMicrotask(() => this.drive());
      return;
    }
    const active = this.active;
    if (!active || this.phase === "quitting") return;
    if (raw.startsWith("info ")) {
      let info: Info | undefined, coherentObservedSet: ObservedSet | undefined, diagnostic: string | undefined;
      try {
        info = parseInfo(raw, active.search.position);
        coherentObservedSet = active.sets.accept(info);
        const progress = this.progress!;
        progress.lastEmissionMs = performance.now();
        if (info.nodes !== undefined) progress.nodes = info.nodes;
        if (info.depth !== undefined) {
          progress.depth = info.depth;
          progress.maxReportedDepth = Math.max(progress.maxReportedDepth ?? 0, info.depth);
        }
      } catch (error) {
        active.sets.reset();
        diagnostic = (error as Error).message;
      }
      this.emit({ kind: "line", raw, segment: active.segment, info, coherentObservedSet, diagnostic });
    } else {
      this.emit({ kind: "line", raw, segment: active.segment });
      if (!/^bestmove (?:[a-h][1-8][a-h][1-8][qrbn]?|0000|\(none\))(?: ponder [a-h][1-8][a-h][1-8][qrbn]?)?$/.test(raw)) return;
      const reason = this.phase === "stopping" ? "stopped" : "bestmove";
      if (reason === "bestmove") this.finished = active.key;
      this.ready(); // also drains unsolicited trailing lines before the next go
      this.end(reason);
    }
  }

  private end(reason: "bestmove" | "stopped" | "interrupted") {
    const segment = this.active?.segment;
    this.active = undefined;
    this.progress = undefined;
    if (segment) this.emit({ kind: "end", segment, reason });
  }

  private fault(message: string) {
    if (this.phase === "quitting") return;
    this.emit({ kind: "fault", engineGeneration: this.generation, message });
    this.terminate(true);
  }

  private terminate(failed: boolean) {
    if (!this.child) return;
    const child = this.child;
    this.retry = failed;
    this.phase = "quitting";
    if (failed) child.kill("SIGTERM");
    else this.send("quit");
    this.alarm(this.deadlines.quit, () => child.kill("SIGKILL"));
  }

  close(): Promise<void> {
    this.closing = true;
    this.desired = "idle";
    const done = new Promise<void>(resolve => this.closeWaiters.push(resolve));
    this.drive();
    return done;
  }
  private resolveClose() { for (const done of this.closeWaiters.splice(0)) done(); }
}
