import { centralRawInventory, compactCentralArchive, exportCentralRaw, retireCentralRaw, verifyCentralRaw } from "./raw-archive.js";

const [command, path, deployment, ...args] = process.argv.slice(2);
const missing = () => {
  throw Error("Expected export|retire|inventory|verify|compact, archive path and deployment; see ANALYSIS_JOURNAL_MAINTENANCE.md");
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
