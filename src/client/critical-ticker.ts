import type { RealProgramme } from "../shared/types.js";

export const criticalTicker = `<aside class="critical-ticker" aria-label="Critical position" hidden>
  <div class="critical-call" role="status"><b>Only move</b><strong></strong></div>
  <div class="critical-scroll"><div class="critical-track"><span></span><span aria-hidden="true"></span></div></div>
  <span class="critical-static">Stockfish &amp; Leela agree</span></aside>`;

export function syncCriticalTicker(app: HTMLElement, s: RealProgramme) {
  const ticker = app.querySelector<HTMLElement>(".critical-ticker");
  if (!ticker) return;
  const sf = s.liveStockfish === undefined || s.liveStockfish?.provider === "sesse" ? s.analysis?.sesse : undefined, lc = s.analysis?.leela;
  const a = sf?.onlyMove, b = lc?.onlyMove;
  if (s.state !== "underway" || s.interrupted || !s.position || !sf?.historyVerified || !lc?.historyVerified || !a || !b || a.san !== b.san) {
    ticker.hidden = true;
    return;
  }
  const [, turn, , , , number] = s.position.actual.fen.split(" ");
  const move = number + (turn === "w" ? ". " : "… ") + a.san;
  const call = ticker.querySelector("strong")!;
  if (call.textContent !== move) call.textContent = move;
  const evidence = `Stockfish · ${a.alternative} costs ${a.gap} win-chance points     •     Leela · ${b.alternative} costs ${b.gap} expected-score points     •     `;
  for (const copy of ticker.querySelectorAll(".critical-track span")) {
    if (copy.textContent !== evidence) copy.textContent = evidence;
  }
  ticker.hidden = false;
}
