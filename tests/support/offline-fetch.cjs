// Optional preload for running integration tests with external fetch providers offline.
// Loopback HTTP, worker mTLS, subprocesses and SQLite still use their real transports.
const original = globalThis.fetch;
globalThis.fetch = (input, ...args) => {
  const url = new URL(input?.url ?? input);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return Promise.reject(new Error("Offline provider fixture"));
  return original(input, ...args);
};
