import { parentPort, workerData } from "node:worker_threads";
import { JournalDb } from "./journal-db.js";

const port = parentPort!;
const db = new JournalDb(workerData.path, workerData.workerId, workerData.bootId, workerData.quotaMiB);
port.postMessage({ id: 0, result: { ...db.bounds(), storage: db.storage(), repaired: db.repaired } });
port.on("message", request => {
  try {
    let result;
    switch (request.op) {
      case "write": result = { ...db.write(request.batch), storage: db.storage() }; break;
      case "page": result = db.page(request.journalId, request.after, request.limit); break;
      case "dispatch": db.dispatch(request.dispatch, performance.now()); result = { ...db.bounds(), storage: db.storage() }; break;
      case "control": result = db.control.status(); break;
      case "mutate": result = { ...db.mutate(request.mutation, performance.now()), bounds: { ...db.bounds(), storage: db.storage() } }; break;
      case "close": db.close(request.clean); break;
      default: throw Error("Unknown journal operation");
    }
    port.postMessage({ id: request.id, result });
    if (request.op === "close") port.close();
  } catch (error) { port.postMessage({ id: request.id, error: (error as Error).message }); }
});
