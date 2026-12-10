import { escape as e } from "./board.js";

export function outcomeEstimate(provider: "Leela" | "Maia", values: [number, number, number],
    {candidate, paired, decimals}: {candidate?: string; paired?: boolean; decimals?: number} = {}): string {
  const labels = ["White win", "Draw", "Black win"];
  return `<div class="wdl" aria-label="${provider} outcome estimate${candidate ? ` after ${e(candidate)}` : " for the current position"}">
    ${paired ? `<div class="outcome-scope">${provider} outcomes${candidate ? " · after " + e(candidate) : ""}</div>` : candidate ? `<div class="outcome-scope">After ${e(candidate)}</div>` : ""}
    <div class="wdl-values">${values.map((value, i) => `<div><span>${labels[i]}</span><strong>${decimals === undefined ? value : value.toFixed(decimals)}%</strong></div>`).join("")}</div>
    <div class="wdl-bar" aria-hidden="true">${values.map((value) => `<i style="width:${value}%"></i>`).join("")}</div>
  </div>`;
}
