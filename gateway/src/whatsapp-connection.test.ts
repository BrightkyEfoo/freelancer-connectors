import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createConnection } from "whatsapp-mcp/connection";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function setup(open?: () => void) {
  const socks: any[] = [];
  const log: string[] = [];
  const c = createConnection({
    minDelayMs: 5,
    maxDelayMs: 20,
    open: async () => {
      open?.();
      const s: any = { ev: new EventEmitter(), user: { id: "1@s.whatsapp.net" }, end: () => log.push("end") };
      socks.push(s);
      return { sock: s, close: () => log.push("close") };
    },
    archiveSession: async () => void log.push("archive"),
  });
  const update = (u: object) => socks.at(-1).ev.emit("connection.update", u);
  const close = (statusCode: number) => update({ connection: "close", lastDisconnect: { error: Object.assign(new Error("x"), { output: { statusCode } }) } });
  return { c, socks, log, update, close };
}

test("logged out: stays up without retrying, and a relink gives a new QR", async () => {
  const { c, socks, log, update, close } = setup();
  await c.start();
  close(401);
  await tick(40);
  assert.equal(c.status().state, "logged_out");
  assert.match(c.status().last_error!, /^401/);
  assert.equal(socks.length, 1, "no hammering with a dead session");
  log.length = 0;
  await c.relink();
  assert.deepEqual(log, ["archive"]);
  update({ qr: "QR1" });
  assert.deepEqual([c.status().state, c.status().qr], ["waiting_for_qr", "QR1"]);
  close(515); // WhatsApp asks for a restart right after the scan
  await tick(10);
  update({ connection: "open" });
  assert.equal(c.status().state, "connected");
  await assert.rejects(c.relink(), /already linked/);
  assert.equal(log.filter((l) => l === "archive").length, 1);
  c.stop();
});

test("replaced and expired QR stop too; reconnect keeps the session", async () => {
  const { c, socks, log, update, close } = setup();
  await c.start();
  close(440);
  assert.equal(c.status().state, "replaced");
  await c.reconnect();
  assert.ok(!log.includes("archive"));
  update({ qr: "Q" });
  close(408);
  await tick(40);
  assert.equal(c.status().state, "qr_expired");
  assert.equal(socks.length, 2);
  c.stop();
});

test("network loss and failed starts are retried; events of an old socket are ignored", async () => {
  let fail = true;
  const { c, socks, update, close } = setup(() => { if (fail) throw new Error("disk"); });
  await c.start();
  assert.deepEqual([c.status().state, c.status().last_error], ["reconnecting", "could not start: disk"]);
  fail = false;
  await tick(30);
  update({ connection: "open" });
  close(428);
  assert.equal(c.status().state, "reconnecting");
  await tick(30);
  update({ connection: "open" });
  socks[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(c.status().state, "connected");
  c.stop();
});
