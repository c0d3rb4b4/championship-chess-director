// One search at a time in an isolated process. The parent owns queue priority and cancellation.
const { readFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const Stockfish = require("stockfish.wasm");

process.once("disconnect", () => process.exit(0));

async function start() {
  const engine = await Stockfish({ wasmBinary: readFileSync(join(dirname(require.resolve("stockfish.wasm")), "stockfish.wasm")) });
  let job, result;
  engine.addMessageListener(line => {
    if (!job) return;
    const match = /\bdepth (\d+)\b.*?\bscore (cp|mate) (-?\d+)\b(?! (?:upperbound|lowerbound))/.exec(line);
    if (match) {
      const white = job.fen.split(" ")[1] === "w";
      const value = Number(match[3]) * (white ? 1 : -1);
      const score = match[2] === "mate" ? (value === 0 ? (white ? "0–1" : "1–0") : (value < 0 ? "−M" : "M") + Math.abs(value))
        : (value > 0 ? "+" : "") + (value / 100).toFixed(2);
      result = { score, depth: Number(match[1]), ...(match[2] === "mate" ? { mate: value } : { pawns: value / 100 }) };
    }
    if (line.startsWith("bestmove")) {
      process.send({ fen: job.fen, result });
      job = undefined;
    }
  });
  engine.postMessage("ucinewgame");
  process.on("message", next => {
    job = next;
    result = undefined;
    engine.postMessage("position fen " + job.fen);
    engine.postMessage("go depth " + job.depth + " movetime " + job.ms);
  });
  process.send("ready");
}
start().catch(() => process.exit(1));
