/**
 * E-mail alert when WhatsApp is durably down, and when it is back.
 *
 * WhatsApp can't warn about itself once the session is gone, so the gateway
 * watches the bridge (GET /status, once a minute) and sends an e-mail through
 * Resend. "Down" means logged_out, or anything but "connected" (bridge
 * unreachable included) for longer than `graceMs`. One e-mail when it goes
 * down, one when it comes back, and never two for the same state within an
 * hour, even across gateway restarts (state kept in a small JSON file).
 * Without RESEND_API_KEY, ALERT_EMAIL_TO and ALERT_EMAIL_FROM nothing runs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AlertConfig {
  resendApiKey: string;
  to: string;
  from: string;
}

export type BridgeProbe = () => Promise<{ state: string; me?: string }>;
export type Mailer = (mail: { subject: string; text: string }) => Promise<void>;

export function resendMailer(cfg: AlertConfig, fetchImpl: typeof fetch = fetch): Mailer {
  return async ({ subject, text }) => {
    const res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: cfg.from, to: [cfg.to], subject, text }),
    });
    // Never echo the response body: it could quote the request.
    if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
  };
}

interface Saved {
  status: "up" | "down";
  lastSent: { up?: number; down?: number };
}

export interface WatcherOptions {
  probe: BridgeProbe;
  mail: Mailer;
  statePath: string;
  publicUrl: string;
  graceMs?: number;
  minGapMs?: number;
  now?: () => number;
  log?: (...a: unknown[]) => void;
}

export function createBridgeWatcher(o: WatcherOptions) {
  const graceMs = o.graceMs ?? 5 * 60_000;
  const minGapMs = o.minGapMs ?? 60 * 60_000;
  const now = o.now ?? Date.now;
  let saved: Saved = { status: "up", lastSent: {} };
  try {
    saved = { ...saved, ...JSON.parse(readFileSync(o.statePath, "utf8")) };
  } catch {
    /* first run */
  }
  const persist = () => {
    try {
      mkdirSync(dirname(o.statePath), { recursive: true });
      writeFileSync(o.statePath, JSON.stringify(saved), { mode: 0o600 });
    } catch (e: any) {
      o.log?.("Alert state not saved:", e?.message ?? e);
    }
  };
  let notConnectedSince: number | null = null;
  let lastState = "unknown";

  async function send(status: "up" | "down") {
    const last = saved.lastSent[status] ?? 0;
    saved.status = status;
    if (now() - last < minGapMs) return persist();
    const when = new Date(now()).toLocaleString("fr-FR", { timeZone: process.env.TZ ?? "Africa/Douala" });
    const mail =
      status === "down"
        ? {
            subject: "WhatsApp débranché sur les connecteurs",
            text:
              `Le bridge WhatsApp n'est plus connecté (état : ${lastState}) depuis ${when}.\n` +
              (lastState === "logged_out"
                ? "La session a été déconnectée depuis le téléphone : il faut relier WhatsApp.\n"
                : "Il ne s'est pas reconnecté tout seul.\n") +
              `Page d'administration : ${o.publicUrl}/admin/whatsapp\n`,
          }
        : { subject: "WhatsApp rebranché sur les connecteurs", text: `Le bridge WhatsApp est de nouveau connecté (${when}).\n` };
    try {
      await o.mail(mail);
      saved.lastSent[status] = now();
    } catch (e: any) {
      o.log?.("Alert e-mail not sent:", e?.message ?? e);
    }
    persist();
  }

  return {
    /** One check. Called every minute by start(); exposed for tests. */
    async check() {
      let state: string;
      try {
        state = (await o.probe()).state;
      } catch {
        state = "unreachable";
      }
      lastState = state;
      if (state === "connected") {
        notConnectedSince = null;
        if (saved.status === "down") await send("up");
        return;
      }
      notConnectedSince ??= now();
      const durable = state === "logged_out" || now() - notConnectedSince >= graceMs;
      if (durable && saved.status === "up") await send("down");
    },
    start(intervalMs = 60_000) {
      const t = setInterval(() => void this.check(), intervalMs);
      t.unref();
      return () => clearInterval(t);
    },
  };
}
