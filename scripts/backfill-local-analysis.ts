// Run offline against an existing shadow archive. Opening the archive takes the
// same exclusive writer lock used by the live recorder.
import {statSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {ShadowArchive} from "../src/analysis/director/archive.js";
const [path,deployment,quota,...extra]=process.argv.slice(2);
if (!path || !deployment || !quota || extra.length || !statSync(path).isFile())
  throw Error("Expected existing archive path, deployment ID and configured quota in MiB");
const probe=new DatabaseSync(path,{readOnly:true});
try {
  if (probe.prepare("SELECT deployment FROM shadow_owner WHERE singleton=1").get()?.deployment!==deployment)
    throw Error("WRONG_DEPLOYMENT");
} finally {probe.close();}
const archive=new ShadowArchive(path,deployment,Number(quota));
try {
  let scanned=0, count;
  do {count=archive.backfillLocalPage();scanned+=count;} while(count);
  console.log(JSON.stringify({observationsScanned:scanned}));
} finally {archive.close();}
