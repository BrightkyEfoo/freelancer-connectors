import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "fc-status-"));
process.env.FREELANCER_CONNECTORS_DIR = DATA;

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { openDb } = await import("whatsapp-mcp/db");
const { registerWhatsAppTools } = await import("whatsapp-mcp/tools");
const { buildAudience, createStatusPublisher, fetchAddressBook, fetchStatusPrivacy, parseStatusPrivacy, STATUS_JID } = await import("whatsapp-mcp/status");
const baileys: any = await import("baileys");

const pn = (n: number) => `23760000000${n}@s.whatsapp.net`;
const lid = (n: number) => `9900000000${n}@lid`;
const ME = { pn: pn(0), lid: lid(0) };
/** Person n is known under pn(n) and lid(n); person 9 can't be resolved. */
const resolver = {
  getLIDsForPNs: async (js: string[]) => js.filter((j) => j !== pn(9)).map((j) => ({ pn: j, lid: lid(Number(j.split("@")[0].slice(-1))) })),
  getPNsForLIDs: async (js: string[]) => js.filter((j) => j !== lid(9)).map((j) => ({ lid: j, pn: pn(Number(j.split("@")[0].slice(-1))) })),
};
const reply = (...lists: any[]) => ({ tag: "iq", attrs: {}, content: [{ tag: "privacy", attrs: {}, content: lists }] });
const list = (type: string, jids: string[] = [], attrs = {}) => ({
  tag: "list", attrs: { type, ...attrs }, content: jids.map((jid) => ({ tag: "user", attrs: { jid } })),
});
const build = (privacy: any, saved: any[], blocked: string[] = []) =>
  buildAudience({ privacy, addressBook: async () => saved, blocked, me: ME, resolver });

test("privacy setting: default list wins, unknown settings are refused", async () => {
  assert.deepEqual(parseStatusPrivacy(reply()), { mode: "contacts", list: [] });
  assert.deepEqual(parseStatusPrivacy(reply(list("whitelist", [pn(1)]), list("blacklist", [pn(2)], { default: "true" }))), { mode: "blacklist", list: [pn(2)] });
  assert.throws(() => parseStatusPrivacy(reply(list("custom_list"))), /not supported/);
  assert.throws(() => parseStatusPrivacy(reply(list("contacts"), list("whitelist"))), /not supported/);
  assert.throws(() => parseStatusPrivacy({ tag: "iq", attrs: {} }), /did not return/);
  const failing = (data: number) => ({ query: async () => { throw Object.assign(new Error("boom"), { data }); } }) as any;
  assert.equal((await fetchStatusPrivacy(failing(404))).mode, "contacts");
  await assert.rejects(fetchStatusPrivacy(failing(500)), /Nothing was published/);
});

test("audience: excluded people are left out whichever id WhatsApp uses for them", async () => {
  const saved = [{ pn: pn(1) }, { pn: pn(2) }, { lid: lid(3) }, { pn: pn(4) }, { pn: pn(0) }, { pn: pn(1), lid: lid(1) }];
  assert.deepEqual((await build({ mode: "contacts", list: [] }, saved)).recipients, [pn(1), pn(2), lid(3), pn(4)]);
  // 2 excluded by LID though saved by number, 3 the other way round, 4 blocked.
  assert.deepEqual((await build({ mode: "blacklist", list: [lid(2), pn(3)] }, saved, [lid(4)])).recipients, [pn(1)]);
  await assert.rejects(build({ mode: "blacklist", list: [lid(9)] }, saved), /could not be identified/);
  // Unknown under its other id, but the saved contact carries both: safe.
  assert.deepEqual((await build({ mode: "blacklist", list: [lid(9)] }, [{ pn: pn(9), lid: lid(9) }, { pn: pn(1) }])).recipients, [pn(1)]);
  await assert.rejects(build({ mode: "contacts", list: [] }, []), /empty address book/);
});

test("audience: 'only share with' never reads the address book", async () => {
  const a = await buildAudience({
    privacy: { mode: "whitelist", list: [lid(5)] }, blocked: [], me: ME, resolver,
    addressBook: async () => assert.fail("not needed"),
  });
  assert.deepEqual(a.recipients, [pn(5)]);
});

test("address book: real sync encoding, deleted and unnamed contacts left out", async () => {
  const keyData = randomBytes(32);
  const keyId = randomBytes(6).toString("base64");
  const OP = baileys.proto.SyncdMutation.SyncdOperation;
  const contact = (jid: string, action: any, operation = OP.SET) => ({
    syncAction: { contactAction: action, timestamp: 1 }, index: ["contact", jid], type: "critical_unblock_low", apiVersion: 2, operation,
  });
  let state = baileys.newLTHashState();
  const patches: Buffer[] = [];
  for (const c of [
    contact(pn(1), { fullName: "Awa", lidJid: lid(1) }),
    contact(pn(2), { fullName: "Paul" }),
    contact(pn(3), { username: "inconnu" }),
    contact(pn(2), { fullName: "Paul" }, OP.REMOVE),
  ]) {
    const r = await baileys.encodeSyncdPatch(c, keyId, state, async () => ({ keyData }));
    state = r.state;
    patches.push(Buffer.from(baileys.proto.SyncdPatch.encode({ ...r.patch, version: { version: state.version } }).finish()));
  }
  // Two pages, to cover paging.
  const asked: any[] = [];
  const sock: any = {
    getMediaHost: () => "mmg.whatsapp.net",
    authState: { keys: { get: async () => ({ [keyId]: { keyData } }) } },
    query: async (q: any) => {
      const { version, return_snapshot } = q.content[0].content[0].attrs;
      asked.push([version, return_snapshot]);
      const page = version === "0" ? patches.slice(0, 2) : patches.slice(2);
      return { tag: "iq", attrs: {}, content: [{ tag: "sync", attrs: {}, content: [{
        tag: "collection",
        attrs: { name: "critical_unblock_low", version: "0", ...(version === "0" ? { has_more_patches: "true" } : {}) },
        content: [{ tag: "patches", attrs: {}, content: page.map((content) => ({ tag: "patch", attrs: {}, content })) }],
      }] }] };
    },
  };
  assert.deepEqual(await fetchAddressBook(sock), [{ pn: pn(1), lid: lid(1) }]);
  assert.deepEqual(asked, [["0", "true"], ["2", "false"]]);
  sock.authState.keys.get = async () => ({});
  await assert.rejects(fetchAddressBook(sock), /Nothing was published/);
});

function publisher(privacyReply: any, dailyLimit = 5) {
  const db = openDb(join(mkdtempSync(join(DATA, "db-")), "messages.db"));
  const sent: any[] = [];
  const box = { privacy: privacyReply };
  const sock: any = {
    user: { id: "237600000000:12@s.whatsapp.net", lid: lid(0) },
    query: async () => box.privacy,
    fetchBlocklist: async () => [],
    signalRepository: { lidMapping: resolver },
    sendMessage: async (jid: string, content: any, options: any) => (sent.push({ jid, content, options }), { key: { id: `S${sent.length}` } }),
  };
  const p = createStatusPublisher({ db, socket: () => sock, enqueue: (job) => job(), dailyLimit, addressBook: async () => [{ pn: pn(1) }, { pn: pn(2) }] });
  return { p, sent, box };
}

test("publish, list and delete a status", async () => {
  const { p, sent, box } = publisher(reply(list("blacklist", [pn(2)])));
  assert.deepEqual(await p.publish({ text: "Bonjour" }), { id: "S1", mode: "blacklist", listed: 1, count: 1 });
  assert.equal(sent[0].jid, STATUS_JID);
  assert.deepEqual(sent[0].options.statusJidList, [pn(1), pn(0)]);
  assert.equal((await p.overview()).active[0].text, "Bonjour");
  // The deletion goes to those who received it, whatever the setting is now.
  box.privacy = reply(list("whitelist", [pn(2)]));
  await p.remove("S1");
  assert.deepEqual(sent[1].options.statusJidList, [pn(1), pn(0)]);
  assert.equal(sent[1].content.delete.id, "S1");
  assert.equal((await p.overview()).active.length, 0);
  await assert.rejects(p.remove("S1"), /already deleted/);
  await assert.rejects(p.remove("X"), /No status/);
});

test("nothing is sent when the audience is unknown or empty, over the limit, or twice at once", async () => {
  const unknown = publisher(reply(list("custom_list")));
  await assert.rejects(unknown.p.publish({ text: "x" }), /not supported/);
  const nobody = publisher(reply(list("whitelist")));
  await assert.rejects(nobody.p.publish({ text: "x" }), /Nobody/);
  assert.match(((await unknown.p.overview()) as any).error, /not supported/);
  assert.equal(unknown.sent.length + nobody.sent.length, 0);
  const one = publisher(reply(list("contacts")), 1);
  const [a, b] = await Promise.allSettled([one.p.publish({ text: "x" }), one.p.publish({ text: "x" })]);
  assert.deepEqual([a.status, b.status], ["fulfilled", "rejected"]);
  await assert.rejects(one.p.publish({ text: "y" }), /Daily safety limit/);
  assert.equal(one.sent.length, 1);
});

test("MCP tools: audience shown in words, server refuses local paths", async () => {
  const calls: any[] = [];
  const srv = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    calls.push([req.method, req.url, raw && JSON.parse(raw)]);
    res.end(JSON.stringify({ id: "S1", mode: "blacklist", listed: 2, count: 40, active: [] }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    const server = new McpServer({ name: "test", version: "0" });
    registerWhatsAppTools(server, {
      db: openDb(join(mkdtempSync(join(DATA, "db-")), "messages.db")),
      bridgeUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, bridgeToken: "t", allowLocalPaths: false,
      resolveMediaUrl: async () => "/tmp/x/photo.jpg",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (name: string, args = {}) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
    assert.match((await call("whatsapp_status_audience")).text, /40 personne\(s\).*Mes contacts sauf\.\.\. \(2 exclu/);
    assert.match((await call("whatsapp_publish_status", { text: "Salut", media_url: "https://x.test/p.jpg" })).text, /Id : S1/);
    assert.equal(calls[1][2].media_path, "/tmp/x/photo.jpg");
    assert.ok((await call("whatsapp_publish_status", {})).isError);
    assert.ok(!(await call("whatsapp_delete_status", { status_id: "S1" })).isError);
    assert.deepEqual(calls.at(-1), ["POST", "/statuses/delete", { id: "S1" }]);
  } finally {
    srv.close();
  }
});
