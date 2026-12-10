import type { LiveAnalysis, RealProgramme } from "./types.js";

export type LiveProviderPolicy = "shadow" | "existing-first" | "local-first" | "local-only";
export interface LiveStockfish {
  version: 1;
  provider: "sesse" | "lichess-cloud" | "local-deep" | "local-queue";
  analysis: LiveAnalysis;
  native?: {
    profile: string; positionKey: string; search: string; journal: string; eventSeq: string;
    firstReceipt: number; eligibleAt: number; depth: number; freshness: "cached";
  };
}

export function presentedStockfish(programme: RealProgramme): LiveAnalysis | undefined {
  return programme.liveStockfish === undefined ? programme.analysis?.sesse : programme.liveStockfish?.analysis;
}
