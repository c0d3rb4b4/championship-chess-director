export interface ShadowStatus {
  state: "connecting" | "awaiting-authority" | "recording" | "backoff" | "blocked" | "disabled";
  path?: number;
  cursor?: string;
  reason?: string;
  engine?: { phase: string; depth?: number; nodes?: string; threads: number; hashMiB: number; sampledAt: number };
}
export interface ShadowReport {
  version: 1;
  configured: boolean;
  enabled: boolean;
  revision: number;
  releasedAlternatives?: {rows:import("../analysis/observations.js").ExactRow[];iterationCompletion:"unknown";
    profile:string;search:string;positionKey:string;firstReceipt:number;eligibleAt:number};
  releasedLocalScores?: {purpose:string; frame?:number; move?:string; depth:number; score:import("../analysis/observations.js").Score;
    positionKey:string; profile:string; search:string; firstReceipt:number; eligibleAt:number}[];
  releasedSample?: { depth:number; score:import("../analysis/observations.js").Score; firstReceipt:number; eligibleAt:number; search:string; positionKey:string };
  centralRetention?: ReturnType<import("../analysis/director/archive.js").ShadowArchive["retain"]>;
  liveProviderPolicy?: import("./live-stockfish.js").LiveProviderPolicy;
  liveProvider?: import("./live-stockfish.js").LiveStockfish["provider"];
  liveProviderRevision?: number;
  publication: "shadow" | "native-live";
  localExecutionOwner: "legacy" | "native" | "none";
  localRecording?: import("../analysis/director/local-recorder.js").LocalRecording;
  deep: ShadowStatus;
}
