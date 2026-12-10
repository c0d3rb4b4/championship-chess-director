import type { MaiaPrediction, MaiaRecap } from "./maia.js";
import type { LocalAnalysis, LocalScore, StockfishSettings } from "./local-stockfish.js";
import type { MusicTuning, MusicVisualization, ProgrammeTheme, PulsePalette, PulsePhaseAnchor } from "./themes.js";

export interface ProgrammeAppearance {
  theme: ProgrammeTheme;
  pulsePalette: PulsePalette;
  visualization: MusicVisualization;
  musicTuning: MusicTuning;
  pulsePhase: PulsePhaseAnchor;
}

export type EngineId = "sesse" | "leela";
export type Command =
  | "restart"
  | "cue-spotlight"
  | "release-move"
  | "return-live";
export interface Piece {
  square: string;
  type: string;
  color: "w" | "b";
}
export interface BoardFrame {
  fen: string;
  pieces: Piece[];
  san: string;
  moveLabel: string;
  from?: string;
  to?: string;
}
export interface Candidate {
  score?: string;
  wdl?: [number, number, number];
  depth?: number;
  moves: string[];
}
export interface EngineView {
  leelaOneMillionWdl?: [number, number, number];
  id: EngineId;
  source: string;
  name: string;
  status: "Cached" | "Provisional" | "Ready" | "Updating for this position";
  score: string;
  scoreLabel: string;
  pawns?: number;
  depth?: number;
  work?: number;
  workUnit?: "nodes" | "visits";
  workDelta?: number;
  workCandidate?: string;
  visitShares?: { san: string; percent: number }[];
  conditionalSan?: string;
  candidates: Candidate[];
  wdl?: [number, number, number];
}
export interface PanelWindow { startMs: number; endMs: number }
export interface ProgrammeCues { nowMs: number; panel?: PanelWindow; moveAtMs?: number }

export interface Scene {
  evaluation?: string;
  kind: "thinking" | "spotlight" | "actual-move";
  instance: string;
  title: string;
  source?: EngineId;
  rootKey?: string;
  frameIndex?: number;
  frames?: BoardFrame[];
}
export interface ProgrammeSnapshot {
  localAnalysis?: LocalAnalysis;
  sequence: number;
  presentationMs: number;
  thinkMs?: number;
  cues?: ProgrammeCues;
  mode: "DEMO";
  connected: boolean;
  game: {
    id: string;
    epoch: number;
    revision: number;
    rootKey: string;
    event: string;
    round: string;
    white: string;
    black: string;
    whiteCountry?: string;
    blackCountry?: string;
    opening: string;
    ply: number;
    turn: "w" | "b";
    moves: string[];
  };
  actual: BoardFrame;
  clocks: { whiteMs: number; blackMs: number };
  engines: EngineView[];
  scene: Scene;
  panel: Panel;
  numbers?: Record<"white" | "black", GameNumbers>;
  moveTimes: MoveTime[];
  history: HistoryRow[];
  ticker: string;
}
export interface OperatorSnapshot {
  programme: ProgrammeSnapshot;
  fixtureTimeMs: number;
  spotlightAtMs: number;
  moveAtMs: number;
  completed: boolean;
  rootVerified: boolean;
  historyDigest: string;
  journalEntries: number;
  timeControl: string;
  providerContract: string;
}

export type Panel = "comparison" | "time" | "history" | "numbers";
export interface MoveTime {
  ply: number;
  san: string;
  elapsedMs: number | null;
}
export interface HistoryRow {
  ply: number;
  san: string;
  rootKey: string;
  revision: number;
  sesse?: { pawns: number; observedMs: number; version: number };
  leela?: { percentages: [number, number, number]; observedMs: number; version: number };
  cutoffMs: number;
}

import type { Catalogue, CatalogueGame, CataloguePlayer, GameSummary } from "./catalogue.js";

export interface ClockReading { whiteMs?: number; blackMs?: number }

export interface ReleasedPosition {
  pgnEvaluations?: { ply: number; pawns?: number; mate?: number }[];
  actual: BoardFrame;
  moves: string[];
  startFen: string;
  revision: number;
  summary: GameSummary & { observedAt: string };
  opening?: string;
  clocks?: ClockReading;
  clockRunning?: boolean;
  clockStartedAt?: number;
  elapsed?: MoveTime[];
}

export interface OnlyMove {
  san: string;
  alternative: string;
  gap: number;
}

export type TablebaseOutcome = "white" | "draw" | "black";

export interface LiveAnalysis {
  stockfishSource?: "Lichess cloud" | "Local Stockfish" | "Native deep" | "Native queue";
  tablebase?: TablebaseOutcome;
  onlyMove?: OnlyMove;
  leelaOneMillionWdl?: [number, number, number];
  line: string[];
  candidates?: Candidate[];
  work?: number;
  progress?: { firstAt: number; count: number; delta?: number; ready: boolean };
  visitShares?: EngineView["visitShares"];
  historyVerified?: boolean;
  depth?: number;
  whiteScore?: string;
  pawns?: number;
  wdl?: [number, number, number];
}

export type LivePanel = Panel | "maia";
export interface LiveProfile {
  version: 2;
  panels: [LivePanel, number][];
  settleMs: number;
  provisionalMs: number;
  longThinkMs: number;
  cooldownMs: number;
  maxPlies: number;
  plyMs: number;
  pressureMs: number;
}
export interface LiveDirection {
  maia?: MaiaPrediction;
  localAnalysis?: LocalAnalysis;
  thinkMs?: number;
  panelWindow?: PanelWindow;
  panel: LivePanel;
  scene: Scene;
  facts: Pick<FinishedRecap, "white" | "black" | "samples" | "opening">;
  clocks?: ClockReading;
  rootKey: string;
}
export type RecapPage = "result" | "numbers" | "time" | "evaluation" | "replay";

export interface MoveQuality {
  accuracy: number | null;
  analysed: number;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export interface GameNumbers {
  bookMoves: number | null;
  quality: MoveQuality;
  moves: number;
  captures: number;
  checks: number;
  castling: "Kingside" | "Queenside" | null;
  promotions: number;
  material: number;
  pawns: number;
}
export interface RecapSide extends GameNumbers {
  timedMoves: number;
  totalMs: number;
  longest?: { label: string; elapsedMs: number };
}

export interface RecapSample {
  pgnEvaluation?: { pawns?: number; mate?: number };
  tablebase?: TablebaseOutcome;
  mate?: number;
  label: string;
  mover?: "w" | "b";
  elapsedMs?: number;
  pawns?: number;
  wdl?: [number, number, number];
}

export interface ReplayFrame {
  boardScore?: string;
  nativeBoardScore?: LocalScore;
  gameId: string;
  ply: number;
  frame: BoardFrame;
  mover?: "w" | "b";
}

export interface FinishedRecap {
  boardScore?: string;
  nativeBoardScore?: LocalScore;
  panelWindow?: PanelWindow;
  page: RecapPage;
  white: RecapSide;
  black: RecapSide;
  samples: RecapSample[];
  opening?: string;
  matchScore?: { white: number; black: number };
  next?: { label: string; start: string | null; remainingSeconds: number | null };
  replay?: ReplayFrame;
}

export type ProgrammeGame = Omit<CatalogueGame, "binding" | "startFen">;

/** Player columns follow game one's colour order throughout the match. */
export interface PublishedAnalysis {
  white: PublishedPlayerAnalysis;
  black: PublishedPlayerAnalysis;
}

export interface PublishedPlayerAnalysis {
  accuracy: number;
  acpl: number;
  inaccuracy: number;
  mistake: number;
  blunder: number;
}

export interface MatchRecap {
  scheduledOrders?: number[];
  /** Current match points in player order once the released results establish the standings. */
  standings?: [number, number];
  players: [CataloguePlayer, CataloguePlayer];
  games: {
    order: number;
    whiteId: string;
    result: GameSummary["result"];
    accuracySource?: "lichess";
    accuracy: [number | null, number | null];
    analysed: [number, number];
    moves: [number, number];
  }[];
  overallAccuracy: [number | null, number | null];
  analysis?: {
    games: number;
    players: [PublishedPlayerAnalysis, PublishedPlayerAnalysis];
  };
  longestThinks: { gameOrder: number; playerId: string; label: string; elapsedMs: number }[];
  latest?: Pick<FinishedRecap, "white" | "black" | "samples" | "opening"> & {
    game: ProgrammeGame;
    maia?: MaiaRecap;
    analysis?: PublishedAnalysis;
    result: NonNullable<GameSummary["result"]>;
  };
  slot: number;
}

export interface WaitingProgramme {
  remainingSeconds: number | null;
  previous?: {
    game: ProgrammeGame;
    result: NonNullable<GameSummary["result"]>;
    replay?: ReplayFrame;
  };
}

export interface RealProgramme extends ProgrammeAppearance {
  cues?: ProgrammeCues;
  mode: "REAL";
  streamId?: string;
  sequence: number;
  selectionEpoch: number;
  eventName: string;
  scheduledGames?: number;
  matchRecap?: MatchRecap;
  matchScore?: FinishedRecap["matchScore"];
  timeZone: string;
  game: ProgrammeGame | null;
  state: "hold" | "unselected" | "pending" | "waiting" | "underway" | "finished" | "unavailable" | "buffering";
  position?: ReleasedPosition;
  interrupted?: boolean;
  analysis?: Partial<Record<EngineId, LiveAnalysis>>;
  liveStockfish?: import("./live-stockfish.js").LiveStockfish | null;
  live?: LiveDirection;
  recap?: FinishedRecap;
  waiting?: WaitingProgramme;
  summary: (GameSummary & { observedAt: string }) | null;
}

export type BroadcastSnapshot = RealProgramme | (ProgrammeSnapshot & ProgrammeAppearance & { selectionEpoch?: number; streamId?: string });

export interface SelectionControls {
  analysisShadow?: import("./analysis-shadow.js").ShadowReport;
  stockfish?: StockfishSettings;
  selectionEpoch: number;
  catalogue: Catalogue;
  direction?: { profile: LiveProfile; held: boolean; automatic: boolean; pinned?: LivePanel };
  feedHealth?: { delayMs: number; lastRead: string | null; sesse: string; leela: string };
  authorityStatus: "idle" | "pending-binding" | "loading" | "verified" | "mismatch" | "unavailable";
  diagnostic: string | null;
}

export type BroadcastOperator = SelectionControls & (OperatorSnapshot | { programme: RealProgramme });
