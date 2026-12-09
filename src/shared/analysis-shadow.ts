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
  publication: "shadow";
  localExecutionOwner: "legacy" | "native" | "none";
  localRecording?: import("../analysis/director/local-recorder.js").LocalRecording;
  deep: ShadowStatus;
}
