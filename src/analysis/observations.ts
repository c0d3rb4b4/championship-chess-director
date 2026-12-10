import { Chess } from "chess.js";
import { counter, integer, playUci, type Position } from "./contracts.js";

type Bound = "exact" | "lowerbound" | "upperbound";
export interface Score { unit: "cp" | "mate"; value: number; bound: Bound }
type Wdl = [number, number, number];
export interface Info {
  depth?: number; seldepth?: number; rank?: number; hashfull?: number; time?: number;
  nodes?: string; nps?: string; tbhits?: string;
  rawScore?: Score; whiteScore?: Score; rawWdl?: Wdl; whiteWdl?: Wdl; pv?: string[];
}

function number(token: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!/^-?\d+$/.test(token)) throw Error("Malformed UCI number");
  return integer(Number(token), min, max, "UCI number");
}
const fields = new Set("depth seldepth multipv hashfull time nodes nps tbhits wdl score pv currmove currmovenumber cpuload string currline refutation".split(" "));

export function parseInfo(line: string, root: Position): Info {
  const words = line.trim().split(/\s+/);
  if (words.shift() !== "info") throw Error("Expected info");
  const info: Info = {};
  for (let i = 0; i < words.length;) {
    const field = words[i++];
    switch (field) {
      case "string": case "currline": case "refutation": return info;
      case "depth": case "seldepth": case "time": info[field] = number(words[i++]); break;
      case "hashfull": info.hashfull = number(words[i++], 0, 1000); break;
      case "multipv": info.rank = number(words[i++], 1, 500); break;
      case "nodes": case "nps": case "tbhits": info[field] = counter(words[i++]); break;
      case "score": {
        const unit = words[i++];
        if (unit !== "cp" && unit !== "mate") throw Error("Unknown UCI score unit");
        const value = number(words[i++], -Number.MAX_SAFE_INTEGER);
        const next = words[i];
        let bound: Bound = "exact";
        if (next === "lowerbound" || next === "upperbound") { bound = next; i++; }
        info.rawScore = { unit, value, bound };
        info.whiteScore = root.turn === "w" ? info.rawScore : { unit, value: -value || 0,
          bound: bound === "lowerbound" ? "upperbound" : bound === "upperbound" ? "lowerbound" : "exact" };
        break;
      }
      case "wdl": {
        const w = number(words[i++], 0, 1000), d = number(words[i++], 0, 1000), l = number(words[i++], 0, 1000);
        if (w + d + l !== 1000) throw Error("Invalid UCI WDL");
        info.rawWdl = [w, d, l];
        info.whiteWdl = root.turn === "w" ? [w, d, l] : [l, d, w];
        break;
      }
      case "pv": {
        const board = new Chess(root.fen);
        const moves: string[] = [];
        while (i < words.length && !fields.has(words[i])) {
          if (moves.length === 256) throw Error("PV exceeds 256 plies");
          const move = words[i++];
          playUci(board, move);
          moves.push(move);
        }
        if (!moves.length) throw Error("Empty PV");
        info.pv = moves;
        break;
      }
      case "upperbound": case "lowerbound": throw Error("Misplaced UCI score bound");
    }
  }
  return info;
}

export interface ExactRow { depth: number; rank: number; whiteScore: Score; pv: string[] }
export interface ObservedSet { iterationCompletion: "unknown"; rows: ExactRow[] }

// One collector per actual go. Only approve batch inference for a transcript-tested engine release.
export class CandidateSets {
  private rows: ExactRow[] = [];
  constructor(private size: number, private testedEmissionOrder: boolean) {}
  reset() { this.rows = []; }
  accept(info: Info): ObservedSet | undefined {
    if (!this.testedEmissionOrder || (!info.rank && !info.pv && !info.rawScore)) return;
    const rank = info.rank ?? (this.size === 1 ? 1 : undefined);
    if (rank === 1) this.reset();
    if (info.depth === undefined || !info.pv?.length || info.whiteScore?.bound !== "exact" ||
        rank !== this.rows.length + 1 || rank > this.size ||
        this.rows.some(row => row.depth !== info.depth || row.pv[0] === info.pv![0])) {
      this.reset();
      return;
    }
    this.rows.push({ rank, depth: info.depth, whiteScore: info.whiteScore, pv: info.pv });
    if (this.rows.length === this.size) {
      const rows = this.rows;
      this.reset();
      return { iterationCompletion: "unknown", rows };
    }
  }
}
