// Optional preload for running integration tests with external fetch providers offline.
// Loopback HTTP, worker mTLS, subprocesses and SQLite still use their real transports.
const original = globalThis.fetch;
globalThis.fetch = (input, ...args) => {
  const url = new URL(input?.url ?? input);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return Promise.reject(new Error("Offline provider fixture"));
  return original(input, ...args);
};

// The Leela transport uses WebSocket separately from fetch. Block it before
// opening a connection so an incompletely configured fixture stays offline.
if (globalThis.WebSocket) {
  const WebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class OfflineWebSocket extends WebSocket {
    constructor(input, protocols) {
      const url = new URL(input);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Offline provider fixture");
      super(input, protocols);
    }
  };
}
