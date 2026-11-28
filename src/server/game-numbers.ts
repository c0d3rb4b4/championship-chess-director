import type { Move } from "chess.js";
import type { GameNumbers, Piece } from "../shared/types.js";

const piecePoints: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

export function gameNumbers(moves: Move[], pieces: Piece[]) {
  const side = (): GameNumbers => ({ moves: 0, checks: 0, captures: 0, promotions: 0, castling: null, material: 0, pawns: 0 });
  const white = side(), black = side();
  for (const move of moves) {
    const stats = move.color === "w" ? white : black;
    stats.moves++;
    if (move.captured) stats.captures++;
    if (/[+#]$/.test(move.san)) stats.checks++;
    if (move.isPromotion()) stats.promotions++;
    if (move.isKingsideCastle()) stats.castling = "Kingside";
    if (move.isQueensideCastle()) stats.castling = "Queenside";
  }
  for (const piece of pieces) {
    const stats = piece.color === "w" ? white : black;
    stats.material += piecePoints[piece.type];
    if (piece.type === "p") stats.pawns++;
  }
  return { white, black };
}
