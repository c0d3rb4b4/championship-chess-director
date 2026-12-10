// One search at a time in an isolated process. The parent owns queue priority and cancellation.
const { readFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
let barrier;
if (process.argv[2]) {
  const { DatabaseSync } = require("node:sqlite");
  const path = process.argv[2];
  barrier = new DatabaseSync(path + ".legacy-lock");
  barrier.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
  process.once("exit", () => barrier.close()); // Retain the read lock for the complete WASM lifetime.
  const state = new DatabaseSync(path, { readOnly: true });
  const owner = state.prepare("SELECT owner FROM local_execution WHERE singleton=1").get()?.owner;
  state.close();
  if (owner !== "legacy") process.exit(0);
}
const Stockfish = require("stockfish.wasm");

process.once("disconnect", () => process.exit(0));

async function start() {
  const engine = await Stockfish({ wasmBinary: readFileSync(join(dirname(require.resolve("stockfish.wasm")), "stockfish.wasm")) });
  let job, result, pv;
  engine.addMessageListener(line => {
    if (!job) return;
    const match = /\bdepth (\d+)\b.*?\bscore (cp|mate) (-?\d+)\b(?! (?:upperbound|lowerbound))/.exec(line);
    if (match) {
      const white = job.fen.split(" ")[1] === "w";
      const value = Number(match[3]) * (white ? 1 : -1);
      const score = match[2] === "mate" ? (value === 0 ? (white ? "0–1" : "1–0") : (value < 0 ? "−M" : "M") + Math.abs(value))
        : (value > 0 ? "+" : "") + (value / 100).toFixed(2);
      pv = /\bpv (.+)$/.exec(line)?.[1];
      result = { score, depth: Number(match[1]), ...(match[2] === "mate" ? { mate: value } : { pawns: value / 100 }) };
    }
    if (line.startsWith("bestmove")) {
      process.send({ fen: job.fen, result, ...(job.moves && { pv }) });
      job = undefined;
    }
  });
  engine.postMessage("ucinewgame");
  process.on("message", next => {
    job = next;
    result = undefined;
    pv = undefined;
    engine.postMessage(job.moves ? "position fen " + job.startFen + " moves " + job.moves.join(" ") : "position fen " + job.fen);
    engine.postMessage("go depth " + job.depth + " movetime " + job.ms);
  });
  process.send("ready");
}
start().catch(() => process.exit(1));
