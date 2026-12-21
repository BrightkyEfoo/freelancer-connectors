/**
 * "Bridge restarted" notice, sent to the user's own WhatsApp (chat with
 * themselves) once the session is connected again.
 *
 * At most one notice per bridge process, and at most one every 10 minutes
 * across processes: a bridge that restarts in a loop must not flood the chat.
 * The notice is not a message to a contact: it doesn't go through the send
 * queue, isn't logged in `sends` and so doesn't count toward the daily limit.
 * When WhatsApp itself is down (logged out, can't reconnect) this channel is
 * gone by definition: the deploy job and /admin report that instead.
 */
import type { DatabaseSync } from "node:sqlite";

export interface RestartNoticeOptions {
  db: DatabaseSync;
  /** Short commit of the code now running, if the deploy passed it (DEPLOY_REVISION). */
  revision?: string;
  minGapMs?: number;
  now?: () => number;
  timeZone?: string;
}

export function createRestartNotice(o: RestartNoticeOptions) {
  const minGapMs = o.minGapMs ?? 10 * 60 * 1000;
  const now = o.now ?? Date.now;
  o.db.exec(`CREATE TABLE IF NOT EXISTS bridge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const get = o.db.prepare(`SELECT value FROM bridge_state WHERE key = ?`);
  const set = o.db.prepare(
    `INSERT INTO bridge_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  const read = (k: string) => (get.get(k) as { value: string } | undefined)?.value;
  const startedAt = now();
  let sentThisProcess = false;

  return {
    startedAt,
    /** Text to send now, or null if this restart was already announced or one went out less than 10 minutes ago. */
    take(): string | null {
      if (sentThisProcess) return null;
      sentThisProcess = true; // whatever happens next, never a second one from this process
      const last = Number(read("last_notice_at") ?? 0);
      const previousRev = read("revision");
      if (o.revision) set.run("revision", o.revision);
      if (last && now() - last < minGapMs) return null;
      set.run("last_notice_at", String(now()));
      const time = new Date(startedAt).toLocaleTimeString("fr-FR", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: o.timeZone ?? process.env.TZ ?? "Africa/Douala",
      });
      const reason =
        o.revision && o.revision !== previousRev ? `déploiement ${o.revision}` : "redémarrage du service";
      return `Bridge WhatsApp redémarré à ${time} (raison : ${reason}), reconnecté.`;
    },
  };
}
