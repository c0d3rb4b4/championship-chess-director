import { presentedStockfish } from "../shared/live-stockfish.js";
import { maiaLive } from "./predictions.js";
import { isPortrait } from "./orientation.js";
import type { ClockReading, EngineView, LivePanel, ProgrammeSnapshot, RealProgramme } from "../shared/types.js";
import { escape as e } from "./board.js";
import { timePanel, recapEvaluation, numbersPanel } from "./statistics.js";

export type BoardProgramme = Omit<ProgrammeSnapshot, "mode" | "clocks" | "panel"> & {
  mode: "DEMO" | "REAL"; clocks?: ClockReading; panel: LivePanel;
  real?: RealProgramme; startPly?: number;
};

export function liveView(s: RealProgramme): BoardProgramme {
  const game = s.game!, p = s.position!, live = s.live!;
  const engines: EngineView[] = [];
  for (const id of ["sesse", "leela"] as const) {
    const a = id === "sesse" ? presentedStockfish(s) : s.analysis?.leela;
    if (!a) continue;
    engines.push({ id, name: id === "sesse" ? "Stockfish" : "Leela", source: id === "sesse" ? a.stockfishSource ?? "Sesse" : "LCZero",
      score: a.whiteScore ?? "", scoreLabel: "White evaluation", status: id === "sesse" && s.liveStockfish?.native ? "Cached" : a.stockfishSource || a.progress?.ready ? "Ready" : "Provisional",
      depth: a.depth, pawns: a.pawns, wdl: a.wdl, leelaOneMillionWdl: a.leelaOneMillionWdl, candidates: a.candidates ?? (a.line.length ? [{ moves: a.line, depth: a.depth }] : []),
      work: a.work, workCandidate: id === "leela" ? a.line[0] : undefined, workUnit: id === "sesse" ? "nodes" : "visits", workDelta: a.progress?.delta, visitShares: a.visitShares });
  }
  const fen = p.startFen.split(" ");
  return { mode: "REAL", real: s, sequence: s.sequence, presentationMs: 0, connected: true,
    startPly: (Number(fen[5]) - 1) * 2 + Number(fen[1] === "b"),
    game: { id: game.id, epoch: s.selectionEpoch, revision: p.revision, rootKey: live.rootKey, event: s.eventName,
      round: game.label, white: game.white.name, black: game.black.name, whiteCountry: game.white.country,
      blackCountry: game.black.country, opening: p.opening ?? "", ply: p.moves.length, turn: p.actual.fen.split(" ")[1] as "w" | "b", moves: p.moves },
    thinkMs: live.thinkMs, localAnalysis: live.localAnalysis,
    actual: p.actual, clocks: live.clocks, engines, scene: live.scene, panel: live.panel, moveTimes: p.elapsed ?? [], history: [], ticker: p.actual.moveLabel };
}

export function livePanel(s: BoardProgramme): string | undefined {
  const live = s.real?.live;
  if (!live) return;
  const facts = live.facts;
  if (s.scene.kind === "actual-move") return `<article class="stat-panel live-score"><h2>Move played</h2>
    <strong>${e(s.actual.moveLabel)}</strong></article>`;
  if (s.panel === "maia" && live.maia) return maiaLive(live.maia, s.game.turn === "w" ? s.game.white : s.game.black);
  if (s.panel === "time") return timePanel(s);
  if (s.panel === "history") {
    const samples = [...facts.samples];
    const i = samples.length - 1;
    const sesse = s.real?.analysis?.sesse;
    if (!sesse?.stockfishSource && (sesse?.pawns !== undefined || sesse?.tablebase)) {
      samples[i] = { ...samples[i], pawns: sesse.pawns, tablebase: sesse.tablebase, mate: undefined };
    }
    samples[i] = { ...samples[i], wdl: s.real?.analysis?.leela?.wdl ?? samples[i].wdl };
    return recapEvaluation({ samples });
  }
  if (s.panel === "numbers") return numbersPanel(facts.white, facts.black, isPortrait() ? facts.opening : undefined);
}
