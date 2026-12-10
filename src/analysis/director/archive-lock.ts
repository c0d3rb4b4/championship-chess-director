import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function lockShadowArchive(path: string) {
  const lock = new DatabaseSync(path + ".lock");
  try {
    lock.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner(id INTEGER)");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

export function withStoppedArchive<T>(
  path: string, deployment: string, action: (db: DatabaseSync) => T, options: { readOnly?: boolean } = {},
): T {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw Error("Use an existing absolute director archive file");
  const lock = lockShadowArchive(path);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, options);
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='shadow_owner' AND type='table'").get())
      throw Error("Unsupported director archive");
    if (db.prepare("SELECT deployment FROM shadow_owner WHERE singleton=1").get()?.deployment !== deployment)
      throw Error("WRONG_DEPLOYMENT");
    return action(db);
  } finally {
    try { db?.close(); } finally { lock.close(); }
  }
}
