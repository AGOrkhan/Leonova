import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, "leonova.db"));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS conversations (
    id            TEXT PRIMARY KEY,
    customer_id   TEXT,
    customer_name TEXT,
    updated_ms    INTEGER NOT NULL DEFAULT 0,
    -- set when a poll may have missed messages (more than 20 arrived between polls)
    gap_ms        INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    created_ms      INTEGER NOT NULL,
    from_id         TEXT,
    from_name       TEXT,
    from_business   INTEGER NOT NULL DEFAULT 0,
    text            TEXT,
    fetched_ms      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_conv_time ON messages (conversation_id, created_ms);
  CREATE INDEX IF NOT EXISTS messages_time ON messages (created_ms);

  CREATE TABLE IF NOT EXISTS state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export function getState(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM state WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setState(key: string, value: string): void {
  db.prepare(
    "INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function deleteState(key: string): void {
  db.prepare("DELETE FROM state WHERE key = ?").run(key);
}

export function getStateNumber(key: string): number | undefined {
  const value = getState(key);
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Cross-process lock stored in SQLite, so a manual `npm run poll` can't overlap
 * with the scheduler. Locks older than `staleMs` are treated as abandoned.
 */
export function tryLock(name: string, staleMs: number): boolean {
  const key = `lock:${name}`;
  const now = Date.now();
  const held = getStateNumber(key);
  if (held !== undefined && now - held < staleMs) return false;
  setState(key, String(now));
  return true;
}

export function unlock(name: string): void {
  deleteState(`lock:${name}`);
}
