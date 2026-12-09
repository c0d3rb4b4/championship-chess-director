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
