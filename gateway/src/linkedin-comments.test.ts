import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated data folder, set before the connector packages are loaded.
process.env.FREELANCER_CONNECTORS_DIR = mkdtempSync(join(tmpdir(), "fc-li-"));

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { registerLinkedInTools } = await import("linkedin-mcp/tools");
const { parseTarget } = await import("linkedin-mcp/comments");
const { saveToken } = await import("linkedin-mcp/store");

const ME = "urn:li:person:me";
const POST = "urn:li:activity:7100000000000000001";
const COMMENT = `urn:li:comment:(${POST},7100000000000000002)`;
await saveToken({ access_token: "tok", expires_at: Date.now() + 30 * 86400000, scope: "w_member_social", person_urn: ME });

// Fake LinkedIn: records the calls, answers what the test set.
const realFetch = globalThis.fetch;
let calls: { url: string; method: string; body: any }[] = [];
let answer: () => Response;
beforeEach(() => {
  calls = [];
  globalThis.fetch = async (url: any, init: any = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return answer();
  };
});
after(() => void (globalThis.fetch = realFetch));

const server = new McpServer({ name: "test", version: "0" });
registerLinkedInTools(server);
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "test", version: "0" });
await Promise.all([server.connect(a), client.connect(b)]);
async function call(name: string, args: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c: any) => c.text).join("\n") as string, isError: !!r.isError };
}

test("parseTarget reads the links LinkedIn gives", () => {
  const post = (s: string) => assert.deepEqual(parseTarget(s), { post: POST }, s);
  post(POST);
  post(`https://www.linkedin.com/feed/update/${POST}/`);
  post(`https://www.linkedin.com/feed/update/${encodeURIComponent(POST)}?utm_source=share`);
  post("https://www.linkedin.com/posts/awa-b_ship-activity-1234567890123-now-activity-7100000000000000001-aB3d?utm_source=share");
  assert.deepEqual(parseTarget("https://fr.linkedin.com/posts/awa_x-share-7100000000000000009-Zz"), { post: "urn:li:share:7100000000000000009" });
  assert.deepEqual(parseTarget("https://www.linkedin.com/posts/awa_x-ugcPost-7100000000000000009-Zz"), { post: "urn:li:ugcPost:7100000000000000009" });

  const reply = (s: string) => assert.deepEqual(parseTarget(s), { post: POST, comment: COMMENT }, s);
  reply(COMMENT);
  const q = encodeURIComponent("urn:li:comment:(activity:7100000000000000001,7100000000000000002)");
  const r = encodeURIComponent("urn:li:comment:(activity:7100000000000000001,7100000000000000003)");
  reply(`https://www.linkedin.com/feed/update/${POST}?commentUrn=${q}`);
  reply(`https://www.linkedin.com/feed/update/${POST}?commentUrn=${q}&replyUrn=${r}`);
  reply(`https://www.linkedin.com/feed/update/${POST}?dashCommentUrn=${encodeURIComponent(`urn:li:fsd_comment:(7100000000000000002,${POST})`)}`);
});

test("parseTarget refuses anything else", () => {
  for (const s of [
    "bonjour",
    "https://lnkd.in/abc",
    "https://www.linkedin.com/in/awa/",
    "https://evil.example/feed/update/urn:li:activity:7100000000000000001",
    "https://notlinkedin.com/feed/update/urn:li:activity:7100000000000000001",
    "urn:li:person:abc",
  ])
    assert.throws(() => parseTarget(s), Error, s);
});

test("comment on a post: /v2 endpoint, member as actor, text sent as is", async () => {
  answer = () => Response.json({ commentUrn: COMMENT, id: "7100000000000000002" }, { status: 201 });
  const r = await call("linkedin_comment", { target: POST, text: "Bravo (vraiment) @Awa !" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(calls, [
    {
      url: `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(POST)}/comments`,
      method: "POST",
      body: { actor: ME, object: POST, message: { text: "Bravo (vraiment) @Awa !" } },
    },
  ]);
  assert.ok(r.text.includes(`Comment URN: ${COMMENT}`));
  const link = /https:\S+/.exec(r.text)![0];
  assert.deepEqual(parseTarget(link), { post: POST, comment: COMMENT }, "the returned link can be reused to reply");
});

test("reply to a comment", async () => {
  answer = () => new Response(null, { status: 201, headers: { "x-restli-id": "7100000000000000004" } });
  const r = await call("linkedin_comment", { target: COMMENT, text: "Merci" });
  assert.match(r.text, /^Reply posted/);
  assert.equal(calls[0].url, `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(COMMENT)}/comments`);
  assert.deepEqual(calls[0].body, { actor: ME, object: POST, message: { text: "Merci" }, parentComment: COMMENT });
  assert.ok(r.text.includes(`urn:li:comment:(${POST},7100000000000000004)`), "id read from the header");
});

test("a created comment is never reported as failed, even with an unreadable answer", async () => {
  answer = () => new Response("not json", { status: 201 });
  const r = await call("linkedin_comment", { target: POST, text: "Merci" });
  assert.equal(r.isError, false);
  assert.match(r.text, /don't post it again/);
});

test("LinkedIn errors are explained and sent once", async () => {
  answer = () => Response.json({ message: "Not enough permissions" }, { status: 403 });
  let r = await call("linkedin_comment", { target: POST, text: "x" });
  assert.ok(r.isError);
  assert.match(r.text, /403.*Not enough permissions.*restricts comments/s);
  assert.equal(calls.length, 1);
  answer = () => new Response("{}", { status: 429 });
  r = await call("linkedin_comment", { target: POST, text: "x" });
  assert.match(r.text, /rate limit/);
});

test("an empty or too long comment never reaches LinkedIn", async () => {
  assert.ok((await call("linkedin_comment", { target: POST, text: "  " })).isError);
  assert.ok((await call("linkedin_comment", { target: POST, text: "a".repeat(1251) })).isError);
  assert.equal(calls.length, 0);
});

test("delete a comment; a post link is refused", async () => {
  answer = () => new Response(null, { status: 204 });
  assert.equal((await call("linkedin_delete_comment", { comment: COMMENT })).isError, false);
  assert.deepEqual(calls, [
    {
      url: `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(POST)}/comments/7100000000000000002?actor=${encodeURIComponent(ME)}`,
      method: "DELETE",
      body: undefined,
    },
  ]);
  assert.ok((await call("linkedin_delete_comment", { comment: POST })).isError);
  assert.equal(calls.length, 1);
});
