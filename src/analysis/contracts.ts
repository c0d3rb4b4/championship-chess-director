import { createHash } from "node:crypto";
import { Chess, validateFen } from "chess.js";

export const protocolVersion = 1;
export function digest(fields: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function integer(value: number, min: number, max: number, label: string) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error("Invalid " + label);
  return value;
}

export function counter(value: string) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value) > 18446744073709551615n) throw Error("Invalid counter");
  return value;
}

export function playUci(board: Chess, move: string) {
  if (typeof move !== "string" || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) throw Error("Illegal UCI move");
  const played = board.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] });
  if (played.lan !== move) throw Error("Illegal UCI move");
  return played;
}

export interface History {
  variant: "standard";
  history: "full" | "from-fen";
  startFen: string;
  movesUci: readonly string[];
}

function canonicalFen(fen: string) {
  if (typeof fen !== "string" || fen.length > 128 || /[\r\n]/.test(fen) ||
      !/ (?:0|[1-9]\d{0,8}) [1-9]\d{0,8}$/.test(fen) || !validateFen(fen).ok)
    throw Error("Invalid FEN");
  return new Chess(fen).fen();
}

// Wire boundaries must reconstruct positions. Never trust a supplied key, FEN or legal move count.
export function position(input: History, expected?: { fen: string; positionKey: string }) {
  if (input.variant !== "standard" || !["full", "from-fen"].includes(input.history) ||
      !Array.isArray(input.movesUci) || input.movesUci.length > 4096) throw Error("Unsupported history");
  const startFen = canonicalFen(input.startFen);
  const movesUci = Object.freeze([...input.movesUci]);
  const board = new Chess(startFen);
  const repetitions = new Map<string, number>();
  function repeated(fen: string) {
    const key = fen.split(" ", 4).join(" ");
    const count = (repetitions.get(key) ?? 0) + 1;
    repetitions.set(key, count);
    return count >= 5;
  }
  let fivefold = repeated(startFen);
  for (const move of movesUci) {
    if (fivefold || Number(board.fen().split(" ")[4]) >= 150 || board.isInsufficientMaterial()) throw Error("Move after terminal root");
    playUci(board, move);
    fivefold = repeated(board.fen());
  }
  const fen = board.fen();
  const positionKey = digest([1, "standard", input.history, startFen, movesUci]);
  if (expected && (fen !== canonicalFen(expected.fen) || positionKey !== expected.positionKey))
    throw Error("History does not match supplied root");
  const legalMoves = Object.freeze(board.moves({ verbose: true }).map(move => move.lan));
  return Object.freeze({ variant: input.variant, history: input.history, startFen, movesUci, fen, positionKey,
    turn: board.turn(), legalMoves, terminal: !legalMoves.length || board.isInsufficientMaterial() || fivefold || Number(fen.split(" ")[4]) >= 150 });
}
export type Position = ReturnType<typeof position>;

export type Limit = Readonly<{ kind: "infinite" } | { kind: "budget"; maxTimeMs: number; maxNodes?: string }>;
export function searchLimit(limit: Limit): Limit {
  if (limit.kind === "infinite") return Object.freeze({ kind: "infinite" });
  if (limit.kind !== "budget") throw Error("Invalid search limit");
  integer(limit.maxTimeMs, 1, 86_400_000, "time budget");
  if (limit.maxNodes !== undefined && counter(limit.maxNodes) === "0") throw Error("Invalid node budget");
  return Object.freeze({ kind: "budget", maxTimeMs: limit.maxTimeMs, ...(limit.maxNodes && { maxNodes: limit.maxNodes }) });
}

export interface Installation {
  readonly role: "deep" | "local";
  readonly architecture?: NodeJS.Architecture;
  readonly binarySha256: string;
  readonly engineName: string;
  readonly multiPvTranscriptSha256?: string;
  readonly threads: number;
  readonly hashMiB: number;
}

// V1 supports standard chess, full strength, embedded NNUE, no tablebases and unrestricted roots.
// The binary digest pins the embedded network and engine defaults. Other modes require distinct profiles.
export function installation(value: Installation): Installation {
  if (!["deep", "local"].includes(value.role) || !/^[a-f0-9]{64}$/.test(value.binarySha256) ||
      typeof value.engineName !== "string" || !/^Stockfish [\w. -]{1,80}$/.test(value.engineName))
    throw Error("Invalid Stockfish installation");
  if (value.multiPvTranscriptSha256 !== undefined && (value.role !== "local" || !/^[a-f0-9]{64}$/.test(value.multiPvTranscriptSha256)))
    throw Error("Invalid MultiPV transcript approval");
  integer(value.threads, 1, value.role === "deep" ? 14 : 4, "threads");
  integer(value.hashMiB, 1, value.role === "deep" ? 32768 : 4096, "hash MiB");
  const architecture = value.architecture ?? process.arch;
  if (!["arm64", "x64"].includes(architecture)) throw Error("Unsupported engine architecture");
  return Object.freeze({ role: value.role, architecture, binarySha256: value.binarySha256, engineName: value.engineName,
    threads: value.threads, hashMiB: value.hashMiB,
    ...(value.multiPvTranscriptSha256 && {multiPvTranscriptSha256: value.multiPvTranscriptSha256}) });
}

export function profileId(node: Installation, multiPv: number, limit: Limit) {
  integer(multiPv, 1, node.role === "deep" ? 1 : 2, "MultiPV");
  if (!node.architecture) throw Error("Profile requires the worker architecture");
  return digest(["stockfish-profile-v1", node.binarySha256, node.engineName, node.architecture,
    "embedded", "standard", "unrestricted", "syzygy-off", "full-strength", node.threads, node.hashMiB,
    multiPv, searchLimit(limit), ...(multiPv > 1 && node.multiPvTranscriptSha256 ? [node.multiPvTranscriptSha256] : [])]);
}

export interface Search {
  readonly binding: string; // Selection, game and mainline revision. Excludes clock-only authority anchors.
  readonly jobId: string;
  readonly position: Position;
  readonly multiPv: number;
  readonly budget: Limit; // Immutable profile contract across visits.
  readonly remaining: Limit; // Actual UCI cap for this segment.
}
