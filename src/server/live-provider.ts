import { Chess } from "chess.js";
import { playUci } from "../analysis/contracts.js";
import type { DeepProjection, LocalAlternativesProjection } from "../analysis/director/projection.js";
import type { ExactRow } from "../analysis/observations.js";
import type { LiveProviderPolicy, LiveStockfish } from "../shared/live-stockfish.js";

const existing = ["sesse", "lichess-cloud", "local-deep", "local-queue"] as const;
const local = ["local-deep", "local-queue", "sesse", "lichess-cloud"] as const;

export function liveProviderPolicy(value: string | undefined): LiveProviderPolicy {
  if (value === undefined || value === "shadow") return "shadow";
  if (value === "existing-first" || value === "local-first" || value === "local-only") return value;
  throw Error("Invalid ANALYSIS_LIVE_PROVIDER_POLICY");
}

export class LiveProviderSelector {
  private root?: string;
  private selected?: string;
  private upgrade?: { key: string; since: number };
  constructor(public policy: LiveProviderPolicy, private readonly stabilityMs = 2000) {}

  choose(root: string | undefined, now: number, candidates: LiveStockfish[]): LiveStockfish | null {
    const order = this.policy === "local-only" ? local.slice(0, 2) : this.policy === "local-first" ? local : existing;
    const choices = this.policy === "shadow" || root === undefined ? [] : order.flatMap(provider =>
      candidates.filter(candidate => candidate.provider === provider));
    const key = (candidate: LiveStockfish) => JSON.stringify([candidate.provider, candidate.native?.profile, candidate.native?.journal]);
    if (this.root !== root) {
      this.root = root;
      this.selected = undefined;
      this.upgrade = undefined;
    }
    const best = choices[0], current = choices.find(candidate => key(candidate) === this.selected);
    if (!best || !current || best === current) {
      this.selected = best && key(best);
      this.upgrade = undefined;
      return best ?? null;
    }
    const preferred = key(best);
    if (this.upgrade?.key !== preferred || this.upgrade.since > now) this.upgrade = { key: preferred, since: now };
    if (now - this.upgrade.since < this.stabilityMs) return current;
    this.selected = preferred;
    this.upgrade = undefined;
    return best;
  }
}

function line(fen: string, row: ExactRow) {
  if (row.whiteScore.bound !== "exact" || !Number.isSafeInteger(row.whiteScore.value) ||
      !Number.isSafeInteger(row.depth) || row.depth < 1 || !row.pv.length || row.pv.length > 256)
    throw Error("Ineligible native result");
  const board = new Chess(fen);
  return row.pv.map(move => playUci(board, move).san);
}

export function nativeLive(item: DeepProjection | LocalAlternativesProjection, fen: string): LiveStockfish | undefined {
  const queued = "set" in item;
  const rows = queued ? item.set.rows : [item.row];
  try {
    const candidates = rows.map(row => {
      const {value, unit} = row.whiteScore;
      return { moves: line(fen, row), depth: row.depth,
        score: unit === "mate" ? `M${value}` : `${value > 0 ? "+" : ""}${(value / 100).toFixed(2)}` };
    });
    const lead = candidates[0];
    const score = rows[0].whiteScore;
    return { version: 1, provider: queued ? "local-queue" : "local-deep",
      analysis: { stockfishSource: queued ? "Native queue" : "Native deep", historyVerified: true,
        line: lead.moves, candidates, depth: lead.depth, whiteScore: lead.score,
        ...(score.unit === "cp" && { pawns: score.value / 100 }) },
      native: { profile: item.profile, positionKey: item.binding.positionKey, search: item.search, journal: item.journal,
        eventSeq: item.seq, firstReceipt: item.firstReceipt, eligibleAt: item.eligibleAt, depth: lead.depth, freshness: "cached" } };
  } catch { return; }
}
