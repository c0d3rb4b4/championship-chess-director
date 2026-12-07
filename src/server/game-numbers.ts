import { DEFAULT_POSITION, type Move } from "chess.js";
import type { GameNumbers, Piece } from "../shared/types.js";
import openingBook from "./opening-book.json" with { type: "json" };
import { moveQuality, type PositionScore } from "./move-quality.js";

const book: Record<string, string> = openingBook;
const piecePoints: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

export function gameNumbers(moves: Move[], pieces: Piece[], scores: (PositionScore | undefined)[] = []) {
  const quality = moveQuality(moves, scores);
  const standardStart = !moves.length || moves[0].before === DEFAULT_POSITION;
  let inBook = standardStart;
  const side = (colour: "white" | "black"): GameNumbers => ({
    quality: quality[colour], bookMoves: standardStart ? 0 : null,
    moves: 0, checks: 0, captures: 0, promotions: 0, castling: null, material: 0, pawns: 0,
  });
  const white = side("white"), black = side("black");
  for (const move of moves) {
    const stats = move.color === "w" ? white : black;
    if (inBook) {
      const position = move.before.split(" ", 4).join(" ");
      inBook = book[position]?.split(" ").includes(move.lan) ?? false;
      if (inBook) stats.bookMoves!++;
    }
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
