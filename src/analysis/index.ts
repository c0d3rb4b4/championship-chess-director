import { createHash } from "node:crypto";
import { CandidateSets } from "./observations.js";
import { isAbsolute } from "node:path";
import { writeArchive } from "./director/archive-page-file.js";
import { readFile } from "node:fs/promises";
import { startWorkerService } from "./service.js";
import { DEFAULT_POSITION } from "chess.js";
import { approvedEngine, type EngineEvent } from "./engine.js";
import { installation, integer, position } from "./contracts.js";
import { LocalSlot } from "./local-slot.js";
import { repairWorkerGeneration } from "./journal-repair.js";
import { compactJournal, exportJournalPage, retireJournalPage } from "./journal-retention.js";

// Explicit local acceptance probe for a pinned native binary. Never starts from the director
// or streamer, never listens on a socket, and always has a finite workload.
async function main(args: string[]) {
  if (args[0] === "archive" && args[1] === "repair-generation" && args.length === 5) {
    const [, , source, target, request] = args;
    console.log(JSON.stringify(repairWorkerGeneration(source, target, JSON.parse(await readFile(request, "utf8"))), null, 2));
    return;
  }
  if (args[0] === "archive" && args[1] === "compact" && args.length === 4) {
    console.log(JSON.stringify(compactJournal(args[2], args[3]), null, 2));
    return;
  }
  if (args[0] === "archive" && args.length === 5 && ["export", "retire"].includes(args[1])) {
    const [, op, journal, workerId, target] = args;
    console.log(JSON.stringify(op === "export" ? exportJournalPage(journal, workerId, target) :
      retireJournalPage(journal, workerId, target), null, 2));
    return;
  }
  if (args[0] === "serve" && args.length === 2) {
    const service = await startWorkerService(JSON.parse(await readFile(args[1], "utf8")));
    const stop = () => { void service.close().catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    return;
  }
  const transcriptPath = args.length === 6 && args[4] === "--transcript" && isAbsolute(args[5]) ? args[5] : undefined;
  if ((args.length !== 4 && !transcriptPath) || args[0] !== "probe")
    throw Error('Usage: analysis-worker.mjs serve CONFIG | probe BINARY SHA256 "Stockfish VERSION" [--transcript ABSOLUTE_PATH] | archive export|retire JOURNAL WORKER_ID ARCHIVE_DIRECTORY_OR_FILE | archive compact JOURNAL WORKER_ID | archive repair-generation BACKUP NEW_JOURNAL REQUEST_JSON');
  const [, path, binarySha256, engineName] = args;
  const node = installation({ role: "local", threads: 1, hashMiB: 16, binarySha256, engineName });
  const launch = await approvedEngine(path, node);
  const root = position({ variant: "standard", history: "full", startFen: DEFAULT_POSITION, movesUci: ["e2e4"] });
  let resolveDone!: () => void, rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  let lines = 0, sets = 0, transcriptBytes = 0;
  const transcript: string[] = [];
  const qualification = new CandidateSets(2, true);
  let observedSets = 0;
  const report = (event: EngineEvent) => {
    if (event.kind === "fault") { rejectDone(Error(event.message)); return; }
    if (event.kind === "start") qualification.reset();
    if (event.kind === "line") {
      if (transcriptPath) {
        const entry = event.raw + "\n";
        transcriptBytes += Buffer.byteLength(entry);
        if (transcriptBytes > 128 * 1024) { rejectDone(Error("Probe transcript exceeds 128 KiB")); return; }
        transcript.push(entry);
      }
      if (event.diagnostic) { rejectDone(Error(event.diagnostic)); return; }
      if (event.info?.pv) lines++;
      if (event.info && qualification.accept(event.info)) observedSets++;
      if (event.coherentObservedSet) sets++;
    }
    if (event.kind === "end") resolveDone();
  };
  const slot = new LocalSlot(node, launch, report);
  const interrupted = () => rejectDone(Error("Probe interrupted"));
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  const deadline = setTimeout(() => rejectDone(Error("Native probe timed out")), 20_000);
  try {
    slot.replace([{ id: "probe", binding: "offline-probe", position: root, purpose: "batch", priority: "background", multiPv: 2,
      budget: { kind: "budget", maxTimeMs: 1500, maxNodes: "20000" }, batchId: "offline-probe" }], "running");
    await done;
    const result = slot.read("probe");
    integer(lines, 1, Number.MAX_SAFE_INTEGER, "number of legal PVs");
    const raw = Buffer.from(transcript.join(""));
    if (transcriptPath) writeArchive(transcriptPath, raw);
    console.log(JSON.stringify({ engineName, binarySha256, architecture: process.arch, runtime: process.version,
      role: node.role, positionKey: root.positionKey,
      legalPvLines: lines, coherentSets: sets, observedSets,
      ...(transcriptPath && {transcriptSha256: createHash("sha256").update(raw).digest("hex")}), batchState: result?.state, nodes: result?.nodes,
      preferred: result?.sample }, null, 2));
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await slot.close();
  }
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
