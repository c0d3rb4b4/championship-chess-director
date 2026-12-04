import { createClientId } from "./client-id.js";
import type { MusicFrame } from "../shared/themes.js";

export function musicTransport(onError: (message: string) => void) {
  const sourceId = createClientId();
  let sending = false;
  let queued: MusicFrame | null | undefined;

  async function send() {
    if (sending || queued === undefined) return;
    const frame = queued;
    queued = undefined;
    sending = true;
    try {
      const response = await fetch("/api/operator/music", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceId, frame }),
        keepalive: frame === null,
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok && frame && queued !== null) {
        const result = await response.json();
        onError(result.error ?? "Programme audio is unavailable.");
      }
    } catch {
      if (frame && queued !== null) onError("Lost the connection to programme audio.");
    } finally {
      sending = false;
      void send();
    }
  }

  return (frame: MusicFrame | null) => {
    // Drop superseded frames when the local server is busy. Never queue old audio.
    queued = frame;
    void send();
  };
}
