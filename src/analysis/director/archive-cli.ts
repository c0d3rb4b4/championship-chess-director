import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { exportProjectionEvidence, importProjectionEvidence } from "./evidence-repair.js";
import { exportCentralHistory } from "./history-export.js";
import { ShadowArchive } from "./archive.js";
import { centralRawInventory, compactCentralArchive, exportCentralRaw, retireCentralRaw, verifyCentralRaw } from "./raw-archive.js";

const [command, path, deployment, ...args] = process.argv.slice(2);
const missing = () => {
  throw Error("Expected export|export-history|retire|inventory|verify|compact|authorize-generation|export-evidence|import-evidence, archive path and deployment; see ANALYSIS_JOURNAL_MAINTENANCE.md");
};
try {
  if (!path || !deployment) missing();
  const [target, option, after] = args;
  let result: unknown;
  switch (command) {
    case "export":
      if (!target || args.length > 3) missing();
      result = exportCentralRaw(path, deployment, target, option === undefined ? undefined : Number(option), after);
      break;
    case "export-history":
      if (!target || !option || args.length > 3) missing();
      result = exportCentralHistory(path, deployment, target, option, after);
      break;
    case "retire":
      if (!target || args.length > 2) missing();
      result = retireCentralRaw(path, deployment, target, option === undefined ? undefined : Number(option));
      break;
    case "inventory":
      if (args.length > 1) missing();
      result = centralRawInventory(path, deployment, target === undefined ? undefined : Number(target));
      break;
    case "verify":
      if (!target || args.length > 2) missing();
      result = verifyCentralRaw(path, deployment, Number(target), option);
      break;
    case "authorize-generation": {
      if (!target || args.length !== 1) missing();
      if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute director archive file");
      const record = JSON.parse(readFileSync(target, "utf8"));
      const archive = new ShadowArchive(path, deployment);
      try { result = archive.authorizeGeneration(record); }
      finally { archive.close(); }
      break;
    }
    case "export-evidence":
      if (!target || args.length < 2) missing();
      result = exportProjectionEvidence(path, deployment, target, args.slice(1));
      break;
    case "import-evidence": {
      const [broadcast, file, sha256, incident] = args;
      if (!broadcast || !file || !sha256 || !incident || args.length !== 4) missing();
      result = importProjectionEvidence(path, deployment, broadcast, file, sha256, incident);
      break;
    }
    case "compact":
      if (args.length) missing();
      result = compactCentralArchive(path, deployment);
      break;
    default:
      missing();
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
