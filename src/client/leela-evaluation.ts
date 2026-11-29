type Wdl = [number, number, number];

// The LCZero Live evaluation badge uses the fixed one-million-node search.
// Reproduce its White-perspective WDL conversion, including decisive outcomes.
export function leelaWdlScore(wdl: Wdl) {
  const white = wdl[0] / 100, black = wdl[2] / 100;
  const logOddsAgainst = (p: number) => Math.log(1 / Math.min(.99975, Math.max(.00025, p)) - 1);
  const againstBlack = logOddsAgainst(black), againstWhite = logOddsAgainst(white);
  let value = 0;
  if (white === 1 || black === 1) value = white === 1 ? Infinity : -Infinity;
  else if (white !== black) {
    const sum = againstBlack + againstWhite;
    value = sum > .000001 ? (againstBlack - againstWhite) / sum :
      .45 * Math.tan(1.56728071628 * Math.max(-.9999, Math.min(.9999, white - black)));
  }
  const score = Number.isFinite(value) ? (value > .005 ? "+" : "") + (Math.abs(value) < .005 ? 0 : value).toFixed(2) : value > 0 ? "+∞" : "−∞";
  return { score, whitePercent: 100 / (1 + 3 ** -value) };
}

export function leelaEvaluation(oneMillion?: Wdl, deep?: Wdl) {
  if (oneMillion) return { label: "White eval · 1M nodes", ...leelaWdlScore(oneMillion) };
  if (deep) {
    const whitePercent = deep[0] + deep[1] / 2;
    return { label: "White expected score", score: (whitePercent / 100).toFixed(2) + " / 1",
      compactScore: Math.round(whitePercent) + "%", whitePercent };
  }
}
