#!/usr/bin/env node
const readline = require("node:readline");
let move = "e2e4";
const input = readline.createInterface({ input: process.stdin });
input.on("line", command => {
  if (command === "uci") {
    console.log("id name Stockfish transcript");
    for (const [name, limit] of [["Threads", 64], ["Hash", 65536], ["Skill Level", 20], ["MultiPV", 10]])
      console.log("option name " + name + " type spin default 1 min 1 max " + limit);
    console.log("uciok");
  }
  if (command === "isready") console.log("readyok");
  if (command.startsWith("position ")) move = command.endsWith("moves e2e4 e7e5") ? "g1f3" : command.endsWith("moves e2e4") ? "e7e5" : "e2e4";
  if (command.startsWith("go ")) console.log("info depth 17 multipv 1 score cp 25 nodes 19000 pv " + move);
  if (command === "stop") console.log("bestmove " + move);
  if (command === "quit") input.close();
});
