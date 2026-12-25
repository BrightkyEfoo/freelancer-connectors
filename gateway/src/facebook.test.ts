import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "fc-fb-"));
process.env.FREELANCER_CONNECTORS_DIR = DATA;

const sec = await import("./security.js");
const { loadConfig } = await import("./config.js");
const { createApp } = await import("./server.js");
const { registerFacebookTools } = await import("facebook-mcp/tools");
const { saveAccount } = await import("facebook-mcp/store");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

// ---------- fake Facebook ----------
interface Call { method: string; host: string; path: string; query: URLSearchParams; auth: string | null; body: any }
let calls: Call[] = [];
let respond: (c: Call) => { status?: number; json: unknown };
const realFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith("facebook.com")) return realFetch(input, init);
    const call: Call = {
      method: init.method ?? "GET",
      host: url.hostname,
      path: url.pathname.replace(/^\/v[\d.]+/, ""),
      query: url.searchParams,
      auth: new Headers(init.headers).get("authorization"),
      body: init.body ? Object.fromEntries(init.body.entries()) : null,
    };
    calls.push(call);
    const r = respond(call);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

const PAGE = { id: "111", name: "Brightky", access_token: "page-token" };
const OTHER = { id: "222", name: "Autre", access_token: "other-token" };
let cleaned: string[] = [];

beforeEach(async () => {
  calls = [];
  cleaned = [];
  let n = 0;
  respond = (c) => {
    if (c.path.endsWith("/photos")) return { json: { id: `photo${++n}` } };
    if (c.path.endsWith("/feed")) return { json: { id: "111_999" } };
    if (c.path.endsWith("/videos")) return { json: { id: "777" } };
    if (c.path === "/111_999") return { json: { success: true, permalink_url: "https://www.facebook.com/brightky/posts/999" } };
    return { json: {} };
  };
  await saveAccount({ connected_at: "now", pages: [PAGE] });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const server = new McpServer({ name: "t", version: "1" });
  registerFacebookTools(server, {
    resolveMediaUrl: async (u) => {
      const p = join(DATA, u.split("/").pop()!);
      writeFileSync(p, "data");
      return p;
    },
    cleanupMedia: async (p) => void cleaned.push(p),
  });
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = (await client.callTool({ name, arguments: args })) as any;
  await client.close();
  return { text: r.content[0].text as string, isError: !!r.isError };
}

test("publishes text with a link using the Page token", async () => {
  const r = await call("facebook_publish_post", { text: "Bonjour", link: "https://example.com/a" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Published on Brightky\. https:\/\/www\.facebook\.com\/brightky\/posts\/999/);
  assert.equal(calls[0].path, "/111/feed");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].auth, "Bearer page-token");
  assert.deepEqual(calls[0].body, { message: "Bonjour", link: "https://example.com/a" });
});

test("several photos: uploaded unpublished, attached in order, temp files removed", async () => {
  const r = await call("facebook_publish_post", { text: "Photos", media_urls: ["https://x.io/a.jpg", "https://x.io/b.png"], alt_texts: ["Un A"] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(calls.slice(0, 3).map((c) => c.path), ["/111/photos", "/111/photos", "/111/feed"]);
  assert.equal(calls[0].body.published, "false");
  assert.equal(calls[0].body.alt_text_custom, "Un A");
  assert.equal(calls[0].body.source.type, "image/jpeg");
  assert.equal(calls[2].body["attached_media[0]"], '{"media_fbid":"photo1"}');
  assert.equal(calls[2].body["attached_media[1]"], '{"media_fbid":"photo2"}');
  assert.equal(cleaned.length, 2);
});

test("video goes to the video host", async () => {
  const r = await call("facebook_publish_post", { text: "Vidéo", media_urls: ["https://x.io/v.mp4"] });
  assert.match(r.text, /videos\/777/);
  assert.equal(calls[0].host, "graph-video.facebook.com");
  assert.equal(calls[0].body.description, "Vidéo");
});

test("scheduling: sent as unpublished with a UNIX time, bad dates refused before any upload", async () => {
  const at = new Date(Date.now() + 3600_000).toISOString();
  const r = await call("facebook_publish_post", { text: "Plus tard", scheduled_at: at, media_urls: ["https://x.io/a.jpg"] });
  assert.match(r.text, /^Scheduled for/);
  assert.equal(calls[0].body.temporary, "true");
  assert.equal(calls[1].body.published, "false");
  assert.equal(calls[1].body.scheduled_publish_time, String(Math.floor(Date.parse(at) / 1000)));
  assert.equal(calls[1].body.unpublished_content_type, "SCHEDULED");
  calls = [];
  for (const ms of [60_000, 40 * 86400_000]) {
    const bad = await call("facebook_publish_post", { text: "x", scheduled_at: new Date(Date.now() + ms).toISOString() });
    assert.match(bad.text, /10 minutes and 30 days/);
    assert.ok(bad.isError);
  }
  assert.equal(calls.length, 0);
});

test("refuses mixed or unsupported files, an empty post, and link + files", async () => {
  for (const args of [
    { media_urls: ["https://x.io/a.jpg", "https://x.io/v.mp4"] },
    { media_urls: ["https://x.io/a.webp"] },
    {},
    { link: "https://example.com", media_urls: ["https://x.io/a.jpg"] },
  ]) {
    assert.ok((await call("facebook_publish_post", args)).isError, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
  assert.equal(cleaned.length, 4);
});

test("a post whose link can't be read is still reported as published", async () => {
  respond = (c) => (c.path.endsWith("/feed") ? { json: { id: "111_999" } } : { status: 500, json: { error: { message: "boom" } } });
  const r = await call("facebook_publish_post", { text: "ok" });
  assert.equal(r.isError, false);
  assert.match(r.text, /https:\/\/www\.facebook\.com\/111_999/);
});

test("several Pages: one must be named", async () => {
  await saveAccount({ connected_at: "now", pages: [PAGE, OTHER] });
  const r = await call("facebook_publish_post", { text: "x" });
  assert.match(r.text, /say which one: Brightky \(111\), Autre \(222\)/);
  assert.equal(calls.length, 0);
  await call("facebook_publish_post", { text: "x", page: "autre" });
  assert.equal(calls[0].path, "/222/feed");
  assert.equal(calls[0].auth, "Bearer other-token");
});

test("list, delete, and errors without the token", async () => {
  respond = () => ({ json: { data: [{ id: "111_5", message: "Salut", scheduled_publish_time: 1800000000 }] } });
  assert.match((await call("facebook_list_posts", { scheduled: true })).text, /\[111_5\] scheduled for 2027-/);
  assert.equal(calls[0].path, "/111/scheduled_posts");
  await call("facebook_delete_post", { id: "111_5" });
  assert.equal(calls[1].method, "DELETE");
  assert.ok((await call("facebook_delete_post", { id: "../me" })).isError);
  assert.equal(calls.length, 2);
  respond = () => ({ status: 400, json: { error: { code: 190, message: "expired" } } });
  const r = await call("facebook_status");
  assert.match(r.text, /no longer valid.*econnect/);
  assert.ok(!r.text.includes("page-token"));
});

test("/admin connects Facebook, stores only Page tokens; /privacy is public", async () => {
  const port = 20000 + Math.floor(Math.random() * 2000);
  const base = `http://localhost:${port}`;
  const secret = "x".repeat(40);
  const gw = createApp(
    loadConfig({
      PUBLIC_URL: base,
      FREELANCER_CONNECTORS_DIR: DATA,
      ADMIN_USERNAME: "b",
      ADMIN_PASSWORD_HASH: sec.hashPassword("correct horse battery", 2 ** 12),
      ADMIN_TOTP_SECRET: sec.newTotpSecret(),
      SESSION_SECRET: secret,
      FACEBOOK_APP_ID: "app-id",
      FACEBOOK_APP_SECRET: "app-secret",
      PRIVACY_CONTACT: "contact@example.com",
    })
  );
  await gw.init();
  const server: Server = await new Promise((ok) => {
    const s = gw.app.listen(port, "127.0.0.1", () => ok(s));
  });
  try {
    const Cookie = `fc_session=${encodeURIComponent(sec.sign(secret, { sid: "s", exp: Date.now() + 60_000 }))}`;
    const get = (p: string, headers: Record<string, string> = { Cookie }) => realFetch(base + p, { redirect: "manual", headers });

    assert.match(await (await get("/privacy", {})).text(), /contact@example\.com/);
    assert.match((await get("/admin/facebook/connect", {})).headers.get("location")!, /^\/login/);

    const dialog = new URL((await get("/admin/facebook/connect")).headers.get("location")!);
    assert.equal(dialog.hostname, "www.facebook.com");
    assert.equal(dialog.searchParams.get("redirect_uri"), `${base}/admin/facebook/callback`);
    assert.match(dialog.searchParams.get("scope")!, /pages_manage_posts/);
    const state = dialog.searchParams.get("state")!;

    respond = (c) => {
      if (c.path === "/oauth/access_token") return { json: { access_token: c.query.has("code") ? "short" : "long-user-token" } };
      if (c.path === "/me") return { json: { name: "Brightman" } };
      if (c.query.has("after")) return { json: { data: [OTHER] } };
      return { json: { data: [PAGE], paging: { next: "yes", cursors: { after: "c1" } } } };
    };
    assert.equal((await get("/admin/facebook/callback?code=c&state=forged")).status, 400);
    assert.equal(calls.length, 0);
    const ok = await get(`/admin/facebook/callback?code=c&state=${state}`);
    assert.equal(ok.headers.get("location"), "/admin?ok=facebook");
    assert.equal((await get(`/admin/facebook/callback?code=c&state=${state}`)).status, 400, "state is single use");

    const file = join(DATA, "facebook-pages.json");
    assert.ok(existsSync(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const saved = readFileSync(file, "utf8");
    assert.ok(!saved.includes("long-user-token"));
    assert.deepEqual(JSON.parse(saved).pages, [PAGE, OTHER]);
    assert.match(await (await get("/admin")).text(), /Brightky, Autre/);
  } finally {
    server.close();
    gw.close();
  }
});
