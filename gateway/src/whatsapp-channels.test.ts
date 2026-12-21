import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated data folder, set before the connector packages are loaded.
const DATA = mkdtempSync(join(tmpdir(), "fc-wa-"));
process.env.FREELANCER_CONNECTORS_DIR = DATA;

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { openDb } = await import("whatsapp-mcp/db");
const { registerWhatsAppTools } = await import("whatsapp-mcp/tools");
const { createChannelNamer, channelNameOf } = await import("whatsapp-mcp/newsletters");

const CHANNEL = "120363425170735815@newsletter";
const GROUP = "120363000000000001@g.us";
const CONTACT = "237600000001@s.whatsapp.net";

function seed() {
  const db = openDb(join(mkdtempSync(join(DATA, "db-")), "messages.db"));
  const chat = db.prepare(`INSERT INTO chats (jid, name, is_group, last_ts, unread) VALUES (?, ?, ?, ?, ?)`);
  chat.run(CHANNEL, "Actu Tech Cameroun", 0, 1_800_000_300, 5);
  chat.run(GROUP, "Equipe projet", 1, 1_800_000_200, 2);
  chat.run(CONTACT, null, 0, 1_800_000_100, 1);
  db.prepare(`INSERT INTO contacts (jid, pn, name) VALUES (?, ?, ?)`).run(CONTACT, CONTACT, "Awa");
  const msg = db.prepare(`INSERT INTO messages (chat_jid, id, sender_jid, from_me, ts, type, text) VALUES (?, ?, ?, 0, ?, 'text', ?)`);
  msg.run(CHANNEL, "m1", CHANNEL, 1_800_000_300, "Nouvelle version de Node");
  msg.run(GROUP, "m2", CONTACT, 1_800_000_200, "Réunion à 10 h");
  msg.run(CONTACT, "m3", CONTACT, 1_800_000_100, "Bonjour");
  return db;
}

async function tools(db: ReturnType<typeof openDb>) {
  const server = new McpServer({ name: "test", version: "0" });
  // A bridge that would fail loudly if a send ever reached it.
  registerWhatsAppTools(server, { db, bridgeUrl: "http://127.0.0.1:9", bridgeToken: "t" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c: any) => c.text).join("\n") as string, isError: !!r.isError };
  };
}

test("list_chats shows the channel by name, marked (chaîne), next to a group and a contact", async () => {
  const call = await tools(seed());
  const { text } = await call("whatsapp_list_chats");
  assert.match(text, /^Actu Tech Cameroun \(chaîne\) \[5 non lus\]/m);
  assert.match(text, /^Equipe projet \(groupe\) \[2 non lus\]/m);
  assert.match(text, /^Awa \[1 non lus\]/m);
  assert.doesNotMatch(text, /^120363425170735815@newsletter/m, "the channel id is no longer the display name");
  assert.match(text, /^Non lus : 8 message\(s\) dans 3 discussion\(s\)\./m);
});

test("channels filter: only, exclude (and the unread summary follows it)", async () => {
  const call = await tools(seed());
  const only = (await call("whatsapp_list_chats", { channels: "only" })).text;
  assert.match(only, /Actu Tech Cameroun \(chaîne\)/);
  assert.doesNotMatch(only, /Equipe projet|Awa/);

  const excl = (await call("whatsapp_list_chats", { channels: "exclude" })).text;
  assert.doesNotMatch(excl, /Actu Tech Cameroun/);
  assert.match(excl, /^Non lus : 3 message\(s\) dans 2 discussion\(s\)\./m);
});

test("a channel still without a name falls back to its id, never to an empty label", async () => {
  const db = seed();
  db.prepare(`UPDATE chats SET name = jid WHERE jid = ?`).run(CHANNEL);
  const { text } = await (await tools(db))("whatsapp_list_chats", { channels: "only" });
  assert.match(text, /^120363425170735815@newsletter \(chaîne\)/m);
});

test("send_message refuses a channel before reaching the bridge", async () => {
  const call = await tools(seed());
  for (const to of [CHANNEL, "Actu Tech Cameroun"]) {
    const r = await call("whatsapp_send_message", { to, text: "test" });
    assert.equal(r.isError, true);
    assert.match(r.text, /chaîne WhatsApp/);
    assert.doesNotMatch(r.text, /bridge/i, "refused before any bridge call");
  }
});

test("channel names: one lookup at a time, spaced out, cached, no retry for 24 h after a failure", async () => {
  const db = seed();
  const A = "111@newsletter", B = "222@newsletter", C = "333@newsletter";
  const add = db.prepare(`INSERT INTO chats (jid, name, is_group, last_ts, unread) VALUES (?, ?, 0, ?, 0)`);
  add.run(A, null, 3);
  add.run(B, A, 2); // stored name equal to another jid: still "named", left alone
  add.run(C, C, 1); // name equal to its own jid: needs a lookup

  let clock = 1_000_000;
  const calls: { jid: string; at: number }[] = [];
  let failC = true;
  const namer = createChannelNamer({
    db,
    isConnected: () => true,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    intervalMs: 1000,
    fetchName: async (jid) => {
      calls.push({ jid, at: clock });
      if (jid === C && failC) throw new Error("rate-overlimit");
      return jid === A ? "Chaîne A" : "Chaîne C";
    },
  });

  await namer.catchUp();
  assert.deepEqual(calls.map((c) => c.jid), [A, C], "only channels without a real name, newest first");
  assert.ok(calls[1].at - calls[0].at >= 1000, "at least one second between two lookups");
  const nameOf = (j: string) => (db.prepare(`SELECT name FROM chats WHERE jid = ?`).get(j) as any).name;
  assert.equal(nameOf(A), "Chaîne A");
  assert.equal(nameOf(C), C, "failed lookup leaves the row untouched");

  // Same day: nothing is asked again, neither by catch-up nor by a new message.
  failC = false;
  clock += 60 * 60 * 1000;
  await namer.catchUp();
  namer.enqueue(C);
  namer.enqueue(A);
  await namer.idle();
  assert.equal(calls.length, 2, "no retry within 24 h, no lookup for a named channel");

  // After 24 h the failed one is tried once more.
  clock += 24 * 60 * 60 * 1000;
  await namer.catchUp();
  assert.equal(calls.length, 3);
  assert.equal(nameOf(C), "Chaîne C");

  // Not a channel: ignored without touching the database.
  namer.enqueue(GROUP);
  namer.enqueue(CONTACT);
  assert.equal(namer.size, 0);
});

test("channel names wait while WhatsApp is disconnected", async () => {
  const db = seed();
  db.prepare(`UPDATE chats SET name = NULL WHERE jid = ?`).run(CHANNEL);
  let connected = false;
  let n = 0;
  const namer = createChannelNamer({ db, isConnected: () => connected, sleep: async () => {}, fetchName: async () => (n++, "X") });
  await namer.catchUp();
  assert.equal(n, 0);
  connected = true;
  await namer.catchUp();
  assert.equal(n, 1);
});

test("channelNameOf reads the name whatever the shape Baileys returns", () => {
  assert.equal(channelNameOf({ id: "1@newsletter", name: "Direct" }), "Direct");
  assert.equal(channelNameOf({ id: "1@newsletter", thread_metadata: { name: { text: "Imbriqué" } } }), "Imbriqué");
  assert.equal(channelNameOf({ id: "1@newsletter", thread_metadata: { name: "Texte" } }), "Texte");
  assert.equal(channelNameOf({ id: "1@newsletter", name: "  " }), null);
  assert.equal(channelNameOf(null), null);
});
