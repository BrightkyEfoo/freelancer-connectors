/**
 * Names of WhatsApp channels (jid ending in @newsletter).
 *
 * History sync gives channels without a name, so list_chats showed their
 * technical id. This module looks the name up through Baileys, slowly:
 * one lookup at a time, about one per second, result kept in the database,
 * and a failed lookup is not retried for 24 hours. Asking WhatsApp for many
 * channels in a burst is the kind of traffic we don't want to show.
 */
import type { DatabaseSync } from "node:sqlite";

export const isChannelJid = (jid: string | null | undefined): boolean => !!jid && jid.endsWith("@newsletter");

/** Pull the channel name out of a Baileys newsletterMetadata() result, whatever its shape. */
export function channelNameOf(meta: unknown): string | null {
  const m = meta as any;
  if (!m || typeof m !== "object") return null;
  const candidates = [m.name, m.thread_metadata?.name, m.thread_metadata?.name?.text, m.name?.text];
  for (const c of candidates) if (typeof c === "string" && c.trim()) return c.trim();
  return null;
}

export interface ChannelNamerOptions {
  db: DatabaseSync;
  /** Ask WhatsApp for the channel name. Return null if it has none. Throw on failure. */
  fetchName: (jid: string) => Promise<string | null>;
  /** False while the socket is down: the queue then waits for the next catch-up. */
  isConnected: () => boolean;
  intervalMs?: number;
  retryAfterMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (...a: unknown[]) => void;
}

export function createChannelNamer(o: ChannelNamerOptions) {
  const intervalMs = o.intervalMs ?? 1000;
  const retryAfterMs = o.retryAfterMs ?? 24 * 60 * 60 * 1000;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  o.db.exec(`CREATE TABLE IF NOT EXISTS channel_lookups (jid TEXT PRIMARY KEY, tried_at INTEGER NOT NULL, ok INTEGER NOT NULL)`);
  const needsName = o.db.prepare(
    `SELECT 1 FROM chats WHERE jid = ? AND (name IS NULL OR trim(name) = '' OR name = jid)
       AND NOT EXISTS (SELECT 1 FROM channel_lookups l WHERE l.jid = chats.jid AND l.ok = 0 AND l.tried_at > ?)`
  );
  const allNeedingName = o.db.prepare(
    `SELECT jid FROM chats WHERE jid LIKE '%@newsletter' AND (name IS NULL OR trim(name) = '' OR name = jid)
       AND NOT EXISTS (SELECT 1 FROM channel_lookups l WHERE l.jid = chats.jid AND l.ok = 0 AND l.tried_at > ?)
     ORDER BY last_ts DESC`
  );
  const setName = o.db.prepare(`UPDATE chats SET name = ? WHERE jid = ?`);
  const record = o.db.prepare(
    `INSERT INTO channel_lookups (jid, tried_at, ok) VALUES (?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET tried_at = excluded.tried_at, ok = excluded.ok`
  );

  const pending: string[] = [];
  const queued = new Set<string>();
  let running: Promise<void> | null = null;
  let lastCall = 0;

  async function drain() {
    while (pending.length && o.isConnected()) {
      const jid = pending.shift()!;
      queued.delete(jid);
      if (!needsName.get(jid, now() - retryAfterMs)) continue;
      const wait = lastCall + intervalMs - now();
      if (wait > 0) await sleep(wait);
      lastCall = now();
      try {
        const name = await o.fetchName(jid);
        if (name) setName.run(name, jid);
        record.run(jid, now(), name ? 1 : 0);
      } catch (e: any) {
        record.run(jid, now(), 0);
        o.log?.(`Channel name lookup failed for ${jid}: ${e?.message ?? e}`);
      }
    }
  }

  function kick() {
    if (!running) running = drain().finally(() => (running = null));
    return running;
  }

  return {
    /** Queue one chat if it is a channel without a name. Cheap for every other jid. */
    enqueue(jid: string | null | undefined) {
      if (!isChannelJid(jid) || queued.has(jid!)) return;
      if (!needsName.get(jid!, now() - retryAfterMs)) return;
      queued.add(jid!);
      pending.push(jid!);
      void kick();
    },
    /** Catch-up on connection: every stored channel still without a name. */
    catchUp() {
      for (const r of allNeedingName.all(now() - retryAfterMs) as { jid: string }[]) {
        if (!queued.has(r.jid)) {
          queued.add(r.jid);
          pending.push(r.jid);
        }
      }
      return kick();
    },
    /** For tests: resolves when the queue is empty. */
    idle: () => running ?? Promise.resolve(),
    get size() {
      return pending.length;
    },
  };
}
