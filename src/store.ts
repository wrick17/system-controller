import { Database, SQLiteError } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "./rules";

class BadEntries extends Error {}

function readState(db: Database) {
  if (db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").get()?.quick_check !== "ok")
    throw new BadEntries();
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS entries (one INTEGER PRIMARY KEY, last_ticket INTEGER, data TEXT);" +
      "CREATE TABLE IF NOT EXISTS history (fingerprint TEXT, folder TEXT, cpu REAL, memory_gb REAL, seconds REAL, ended REAL);" +
      "CREATE INDEX IF NOT EXISTS same_command ON history (fingerprint, folder);",
  );
  const row = db.query<{ last_ticket: number; data: string }, []>("SELECT last_ticket, data FROM entries").get();
  const ticket = row?.last_ticket ?? 0;
  let entries: unknown;
  try {
    entries = JSON.parse(row ? row.data : "[]");
  } catch {
    throw new BadEntries();
  }
  if (!Array.isArray(entries)) throw new BadEntries();
  return { db, ticket, entries: entries as Entry[] };
}

export function openState(folder: string) {
  const path = join(folder, "state.db");
  const open = () => {
    const db = new Database(path);
    try {
      return readState(db);
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    return open();
  } catch (error) {
    if (
      !(error instanceof BadEntries) &&
      !(error instanceof SQLiteError && (error.code?.startsWith("SQLITE_CORRUPT") || error.code === "SQLITE_NOTADB"))
    )
      throw error;
    const backup = path + ".corrupt-" + Date.now() + "-" + randomBytes(4).toString("hex");
    renameSync(path, backup);
    for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) renameSync(path + suffix, backup + suffix);
    return open();
  }
}

export function readKey(folder: string) {
  const path = join(folder, "key");
  if (!existsSync(path) || readFileSync(path).length !== 32) writeFileSync(path, randomBytes(32), { mode: 0o600 });
  chmodSync(path, 0o600);
  return readFileSync(path);
}
