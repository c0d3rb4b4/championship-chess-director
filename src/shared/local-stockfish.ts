export interface StockfishSettings { depth: number; seconds: number }
export interface LocalScore {
  score: string;
  depth: number;
  pawns?: number;
  mate?: number;
  source?: { provider: "local-queue"; profile: string };
}
export interface LocalAnalysis {
  candidates: Record<string, LocalScore>;
  variation?: (LocalScore | null)[];
}

export const defaultStockfish: StockfishSettings = { depth: 12, seconds: 5 };
export function isStockfishSettings(value: unknown): value is StockfishSettings {
  const s = value as StockfishSettings | null;
  return !!s && Number.isInteger(s.depth) && s.depth >= 6 && s.depth <= 32 &&
    Number.isInteger(s.seconds) && s.seconds >= 1 && s.seconds <= 60;
}
