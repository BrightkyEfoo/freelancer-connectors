import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DIR = mkdtempSync(join(tmpdir(), "fc-notif-"));
process.env.FREELANCER_CONNECTORS_DIR = DIR;
const { createRestartNotice } = await import("whatsapp-mcp/restart-notice");
const { createBridgeWatcher, resendMailer } = await import("./alerts.js");

const MIN = 60_000;

test("restart notice: one per process, none within 10 minutes of the last, names the deploy", () => {
  const db = new DatabaseSync(":memory:");
  let clock = Date.parse("2026-12-21T20:40:00Z");
  const a = createRestartNotice({ db, revision: "8cc4165", now: () => clock, timeZone: "Africa/Douala" });
  const first = a.take();
  assert.equal(first, "Bridge WhatsApp redémarré à 21:40 (raison : déploiement 8cc4165), reconnecté.");
  assert.equal(a.take(), null, "a reconnection of the same process says nothing");

  clock += 3 * MIN; // crash loop: a new process three minutes later
  assert.equal(createRestartNotice({ db, revision: "8cc4165", now: () => clock }).take(), null);

  clock += 15 * MIN; // same code, later restart: not called a deploy
  assert.match(createRestartNotice({ db, revision: "8cc4165", now: () => clock }).take() ?? "", /raison : redémarrage du service/);
});

test("restart notice is not a send: the sends table (daily limit) is untouched", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sends (ts INTEGER NOT NULL, to_jid TEXT NOT NULL)`);
  createRestartNotice({ db }).take();
  assert.equal((db.prepare(`SELECT count(*) AS n FROM sends`).get() as any).n, 0);
});

function watcher(probeState: () => string, opts: { statePath?: string } = {}) {
  let clock = 1_000_000_000;
  const mails: string[] = [];
  const w = createBridgeWatcher({
    probe: async () => {
      const s = probeState();
      if (s === "unreachable") throw new Error("ECONNREFUSED");
      return { state: s };
    },
    mail: async (m) => void mails.push(m.subject),
    statePath: opts.statePath ?? join(mkdtempSync(join(DIR, "w-")), "state.json"),
    publicUrl: "https://mcp.example.test",
    now: () => clock,
  });
  return { w, mails, tick: (ms: number) => (clock += ms) };
}

test("alert e-mail: short blips are ignored, a durable outage sends one mail, recovery one more", async () => {
  let state = "connected";
  const { w, mails, tick } = watcher(() => state);
  await w.check();
  state = "reconnecting";
  await w.check();
  tick(2 * MIN);
  await w.check();
  state = "connected";
  await w.check();
  assert.deepEqual(mails, [], "a 2-minute reconnection is not an outage");

  state = "unreachable";
  await w.check();
  for (let i = 0; i < 10; i++) (tick(MIN), await w.check());
  assert.deepEqual(mails, ["WhatsApp débranché sur les connecteurs"], "one mail, not one per minute");

  state = "connected";
  await w.check();
  assert.deepEqual(mails, ["WhatsApp débranché sur les connecteurs", "WhatsApp rebranché sur les connecteurs"]);
});

test("alert e-mail: logged_out alerts at once; flapping sends at most one mail per state per hour", async () => {
  let state = "logged_out";
  const { w, mails, tick } = watcher(() => state);
  await w.check();
  assert.equal(mails.length, 1);
  for (let i = 0; i < 5; i++) {
    tick(MIN);
    state = "connected";
    await w.check();
    tick(MIN);
    state = "logged_out";
    await w.check();
  }
  assert.equal(mails.length, 2, "one down, one up, then silence for the hour");
  tick(60 * MIN);
  state = "connected";
  await w.check();
  assert.equal(mails.length, 3);
});

test("alert state survives a gateway restart (no repeat mail)", async () => {
  const statePath = join(mkdtempSync(join(DIR, "p-")), "state.json");
  const a = watcher(() => "logged_out", { statePath });
  await a.w.check();
  const b = watcher(() => "logged_out", { statePath });
  await b.w.check();
  assert.equal(a.mails.length + b.mails.length, 1);
});

test("Resend mailer: bearer key, JSON body, error without leaking the key", async () => {
  let seen: any;
  const ok = resendMailer({ resendApiKey: "re_test_key", to: "moi@example.test", from: "Alertes <a@example.test>" }, (async (url: string, init: any) => {
    seen = { url, auth: init.headers.Authorization, body: JSON.parse(init.body) };
    return new Response("{}", { status: 200 });
  }) as any);
  await ok({ subject: "s", text: "t" });
  assert.equal(seen.url, "https://api.resend.com/emails");
  assert.equal(seen.auth, "Bearer re_test_key");
  assert.deepEqual(seen.body, { from: "Alertes <a@example.test>", to: ["moi@example.test"], subject: "s", text: "t" });

  const ko = resendMailer({ resendApiKey: "re_test_key", to: "x", from: "y" }, (async () => new Response("bad re_test_key", { status: 403 })) as any);
  await assert.rejects(ko({ subject: "s", text: "t" }), (e: Error) => e.message === "Resend HTTP 403");
});

test("no Resend key: alerts are off, config loads without error", async () => {
  const { loadConfig } = await import("./config.js");
  const base = { PUBLIC_URL: "http://localhost:1", ADMIN_USERNAME: "a", ADMIN_PASSWORD_HASH: "scrypt:x", ADMIN_TOTP_SECRET: "t", SESSION_SECRET: "x".repeat(40) };
  assert.equal(loadConfig(base).alerts, null);
  assert.equal(loadConfig({ ...base, RESEND_API_KEY: "re_x", ALERT_EMAIL_TO: "a@b.c", ALERT_EMAIL_FROM: "c@d.e" }).alerts?.to, "a@b.c");
});
