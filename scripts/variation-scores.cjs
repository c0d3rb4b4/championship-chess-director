// A separate process keeps fixed-depth searches off the broadcast event loop.
const { readFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const Stockfish = require("stockfish.wasm");
process.once("message", async fens => {
  const engine = await Stockfish({ wasmBinary: readFileSync(join(dirname(require.resolve("stockfish.wasm")), "stockfish.wasm")) });
  let ply = 0, score;
  function search() {
    score = undefined;
    engine.postMessage("ucinewgame");
    engine.postMessage("position fen " + fens[ply]);
    engine.postMessage("go depth 12");
  }
  engine.addMessageListener(line => {
    const match = /\bscore (cp|mate) (-?\d+)\b(?! (?:upperbound|lowerbound))/.exec(line);
    if (match) {
      const white = fens[ply].split(" ")[1] === "w";
      const value = Number(match[2]) * (white ? 1 : -1);
      score = match[1] === "mate" ? (value === 0 ? (white ? "0–1" : "1–0") : (value < 0 ? "−M" : "M") + Math.abs(value)) :
        (value > 0 ? "+" : "") + (value / 100).toFixed(2);
    }
    if (!line.startsWith("bestmove")) return;
    const last = ply === fens.length - 1;
    process.send({ ply, score }, () => { if (last) process.exit(0); });
    if (!last) { ply++; search(); }
  });
  search();
});
