export interface MaiaMove {
  san: string;
  uci: string;
  probability: number;
}
export interface MaiaPrediction {
  moves: MaiaMove[];
  chances?: [number, number, number]; // White, draw, Black, on a 0–1 scale
  blunderRisk?: number;
}
export interface MaiaCalls {
  maia: number;
  stockfish: number;
  moves: number;
}
export interface MaiaRecap {
  white: MaiaCalls;
  black: MaiaCalls;
  totalPlies: number;
  surprise?: { label: string; probability: number };
}
