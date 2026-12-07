// Usage: node scripts/build-opening-book.mjs /path/to/lichess-org/chess-openings
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Chess } from "chess.js";

const directory = process.argv[2];
if (!directory) throw new Error("Supply a chess-openings checkout (see README).");
const book = new Map();
for (const volume of ["a", "b", "c", "d", "e"]) {
  const rows = readFileSync(join(directory, volume + ".tsv"), "utf8").trimEnd().split(/\r?\n/).slice(1);
  for (const row of rows) {
    const board = new Chess();
    const pgn = row.split("\t")[2];
    for (const san of pgn.split(/\s+/).filter(token => !/^\d+\.$/.test(token))) {
      const move = board.move(san);
      const position = move.before.split(" ", 4).join(" ");
      if (!book.has(position)) book.set(position, new Set());
      book.get(position).add(move.lan);
    }
  }
}
const entries = [...book.keys()].sort().map(key =>
  "  " + JSON.stringify(key) + ": " + JSON.stringify([...book.get(key)].sort().join(" ")));
writeFileSync(new URL("../src/server/opening-book.json", import.meta.url), "{\n" + entries.join(",\n") + "\n}\n");
