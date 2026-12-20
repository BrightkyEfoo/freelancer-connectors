import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { DIR, DB_PATH } from "./paths.js";

export function openDb(path = DB_PATH): DatabaseSync {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      is_group INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER,
      unread INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,   -- lid or pn jid
      lid TEXT,
      pn TEXT,                -- phone number jid (xxx@s.whatsapp.net)
      name TEXT,              -- name saved in your address book
      notify TEXT             -- name the contact chose
    );
    CREATE TABLE IF NOT EXISTS messages (
      chat_jid TEXT NOT NULL,
      id TEXT NOT NULL,
      sender_jid TEXT,
      sender_name TEXT,
      from_me INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      type TEXT,
      text TEXT,
      PRIMARY KEY (chat_jid, id)
    );
    CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_jid, ts);
    CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
  `);
  return db;
}
