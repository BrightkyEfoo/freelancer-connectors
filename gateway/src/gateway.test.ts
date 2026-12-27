import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

// Isolated data folder, set before the connector packages are loaded.
const DATA = mkdtempSync(join(tmpdir(), "fc-gw-"));
process.env.FREELANCER_CONNECTORS_DIR = DATA;

const sec = await import("./security.js");
const { isAllowedRedirectUri } = await import("./oauth/provider.js");
const { isPublicAddress, createDownloader } = await import("./media.js");
const { loadConfig } = await import("./config.js");
const { createApp } = await import("./server.js");

const PASSWORD = "correct horse battery staple";
const TOTP = sec.newTotpSecret();
const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = `http://localhost:${PORT}`;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const BRIDGE_TOKEN = "bridge-test-token";

let server: Server;
let bridge: Server;
let gw: ReturnType<typeof createApp>;

before(async () => {
  // Fake WhatsApp bridge.
  let state = "qr";
  bridge = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${BRIDGE_TOKEN}`) return res.writeHead(401).end("{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/status") return res.end(JSON.stringify({ state, since: "now", last_error: "401: <gone>" }));
    if (req.url === "/qr") return res.end(JSON.stringify({ state, qr: state === "qr" ? "2@fake-qr-payload" : null }));
    if (req.url === "/relink" && req.method === "POST") state = "qr";
    if (req.url === "/test-logout") state = "logged_out";
    res.end("{}");
  });
  await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
  const bridgePort = (bridge.address() as AddressInfo).port;

  const cfg = loadConfig({
    PUBLIC_URL: BASE,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    FREELANCER_CONNECTORS_DIR: DATA,
    ADMIN_USERNAME: "brightman",
    ADMIN_PASSWORD_HASH: sec.hashPassword(PASSWORD, 2 ** 12),
    ADMIN_TOTP_SECRET: TOTP,
    SESSION_SECRET: "x".repeat(40),
    BRIDGE_TOKEN,
    BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
    LINKEDIN_CLIENT_ID: "li-id",
    LINKEDIN_CLIENT_SECRET: "li-secret",
  });
  gw = createApp(cfg);
  await gw.init();
  await new Promise<void>((r) => (server = gw.app.listen(PORT, "127.0.0.1", () => r())));
});

after(() => {
  server?.close();
  bridge?.close();
  gw?.close();
});

// ---------- unit tests ----------
test("password hash round trip, no $ in the hash", () => {
  const h = sec.hashPassword("hunter2hunter2", 2 ** 12);
  assert.ok(!h.includes("$"));
  assert.ok(sec.verifyPassword("hunter2hunter2", h));
  assert.ok(!sec.verifyPassword("hunter2hunter3", h));
});

test("TOTP matches RFC 6238 test vector", () => {
  const secret = sec.base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(sec.totpAt(secret, Math.floor(59 / 30)), "287082");
  assert.equal(sec.totpAt(secret, Math.floor(1111111109 / 30)), "081804");
  const now = Date.now();
  assert.notEqual(sec.verifyTotp(TOTP, sec.totpAt(TOTP, Math.floor(now / 30000)), now), null);
  assert.equal(sec.verifyTotp(TOTP, "000000x", now), null);
});

test("signed values reject tampering", () => {
  const v = sec.sign("secret", { a: 1 });
  assert.deepEqual(sec.unsign("secret", v), { a: 1 });
  assert.equal(sec.unsign("other", v), null);
  assert.equal(sec.unsign("secret", v.slice(0, -2) + "xx"), null);
});

test("redirect URI allow-list", () => {
  assert.ok(isAllowedRedirectUri(CALLBACK));
  assert.ok(isAllowedRedirectUri("http://localhost:53682/callback"));
  assert.ok(isAllowedRedirectUri("http://127.0.0.1:9999/callback"));
  assert.ok(!isAllowedRedirectUri("https://evil.example/callback"));
  assert.ok(!isAllowedRedirectUri("http://localhost.evil.example/callback"));
  assert.ok(!isAllowedRedirectUri("http://user@localhost:1/cb"));
  assert.ok(isAllowedRedirectUri("https://my.app/cb", ["https://my.app/cb"]));
});

test("SSRF guard", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  const d = createDownloader({ tmpDir: join(DATA, "tmp"), maxBytes: 1024 });
  await assert.rejects(d.download("http://example.com/a.png"), /https/);
  await assert.rejects(d.download("https://127.0.0.1/a.png"), /private/);
  await assert.rejects(d.download("https://[::1]/a.png"), /private/);
  await assert.rejects(d.download("https://localhost/a.png"), /private/);
  await assert.rejects(d.download("https://user:pw@example.com/a.png"), /credentials/);
});

// ---------- end-to-end OAuth + MCP ----------
const b64url = (b: Buffer) => b.toString("base64url");
const get = (path: string, headers: Record<string, string> = {}) => fetch(BASE + path, { redirect: "manual", headers });
const postForm = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(BASE + path, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body),
  });

async function mcp(token: string, method: string, params: object = {}, id = 1) {
  const r = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await r.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return { status: r.status, body: data ? JSON.parse(data.slice(6)) : text ? JSON.parse(text) : null };
}

test("full flow: discovery, DCR, login + TOTP, consent, token, MCP, refresh rotation", async () => {
  // 1. Unauthenticated MCP call points to the resource metadata.
  const r401 = await fetch(BASE + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r401.status, 401);
  assert.match(r401.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);

  const prm = await (await get("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(prm.resource, `${BASE}/mcp`);
  const asm = await (await get("/.well-known/oauth-authorization-server")).json();
  assert.equal(asm.registration_endpoint, `${BASE}/register`);
  assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);

  // 2. Dynamic client registration: foreign redirect refused, Claude's accepted.
  const bad = await fetch(BASE + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], client_name: "x" }),
  });
  assert.equal(bad.status, 400);
  const reg = await fetch(BASE + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: "Claude", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }),
  });
  assert.equal(reg.status, 201);
  const client = await reg.json();

  // 3. Authorize with PKCE -> consent page -> login.
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
    resource: `${BASE}/mcp`,
  });
  const auth = await get(`/authorize?${q}`);
  assert.equal(auth.status, 302);
  const consentPath = auth.headers.get("location")!;
  assert.match(consentPath, /^\/consent\?req=/);

  const noSession = await get(consentPath);
  assert.equal(noSession.status, 302);
  assert.match(noSession.headers.get("location")!, /^\/login\?next=/);

  const wrong = await postForm("/login", { username: "brightman", password: "nope", totp: "123456", next: consentPath });
  assert.equal(wrong.status, 401);

  const code6 = sec.totpAt(TOTP, Math.floor(Date.now() / 30000));
  const login = await postForm("/login", { username: "brightman", password: PASSWORD, totp: code6, next: consentPath });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("location"), consentPath);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];

  // Same TOTP code can't be replayed.
  const replay = await postForm("/login", { username: "brightman", password: PASSWORD, totp: code6, next: "/admin" });
  assert.equal(replay.status, 401);

  // 4. Consent: CSRF required, then approve.
  const page = await (await get(consentPath, { Cookie: cookie })).text();
  assert.match(page, /claude\.ai/);
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const reqId = page.match(/name="req" value="([^"]+)"/)![1];
  const noCsrf = await postForm("/consent", { req: reqId, action: "approve", csrf: "bad" }, { Cookie: cookie });
  assert.equal(noCsrf.status, 403);
  const ok = await postForm("/consent", { req: reqId, action: "approve", csrf }, { Cookie: cookie });
  assert.equal(ok.status, 303);
  const cb = new URL(ok.headers.get("location")!);
  assert.equal(cb.origin + cb.pathname, CALLBACK);
  assert.equal(cb.searchParams.get("state"), "st4te");
  const code = cb.searchParams.get("code")!;

  // 5. Token exchange: wrong verifier fails, right one works, code is single use.
  const tokenReq = (body: Record<string, string>) => postForm("/token", { client_id: client.client_id, ...body });
  const badPkce = await tokenReq({ grant_type: "authorization_code", code, code_verifier: b64url(randomBytes(32)), redirect_uri: CALLBACK });
  assert.equal(badPkce.status, 400);
  const tok = await tokenReq({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CALLBACK, resource: `${BASE}/mcp` });
  assert.equal(tok.status, 200);
  const tokens = await tok.json();
  assert.match(tokens.access_token, /^fca_/);
  assert.match(tokens.refresh_token, /^fcr_/);
  const again = await tokenReq({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CALLBACK });
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, "invalid_grant");

  // 6. MCP: initialize + tools/list.
  const init = await mcp(tokens.access_token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, "brightky-connectors");
  const list = await mcp(tokens.access_token, "tools/list", {}, 2);
  const tools = list.body.result.tools as any[];
  const names = tools.map((t) => t.name);
  for (const n of ["linkedin_publish_post", "linkedin_whoami", "whatsapp_send_message", "whatsapp_get_messages", "whatsapp_get_media"]) {
    assert.ok(names.includes(n), n);
  }
  const publish = tools.find((t) => t.name === "linkedin_publish_post");
  assert.ok(publish.inputSchema.properties.media_urls, "media_urls offered");
  assert.ok(!publish.inputSchema.properties.media_paths, "no local paths on the server");
  const send = tools.find((t) => t.name === "whatsapp_send_message");
  assert.ok(send.inputSchema.properties.media_url && !send.inputSchema.properties.media_path);

  const who = await mcp(tokens.access_token, "tools/call", { name: "linkedin_whoami", arguments: {} }, 3);
  assert.match(who.body.result.content[0].text, /Not connected/);

  // 7. Refresh rotation: new pair works, old refresh and old access die.
  const ref = await tokenReq({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(ref.status, 200);
  const t2 = await ref.json();
  assert.notEqual(t2.refresh_token, tokens.refresh_token);
  const reuse = await tokenReq({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");
  assert.equal((await mcp(tokens.access_token, "tools/list")).status, 401);
  assert.equal((await mcp(t2.access_token, "tools/list")).status, 200);

  // 8. Admin page shows WhatsApp QR state and the connected app; revoke kills tokens.
  const admin = await (await get("/admin", { Cookie: cookie })).text();
  assert.match(admin, /Lier WhatsApp/);
  assert.match(admin, /Claude/);
  const wa = await (await get("/admin/whatsapp", { Cookie: cookie })).text();
  assert.match(wa, /class="qr"><svg/);
  // Logged out: the page says why and offers a new QR code.
  const { port } = bridge.address() as AddressInfo;
  await fetch(`http://127.0.0.1:${port}/test-logout`, { headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` } });
  const out = await (await get("/admin/whatsapp", { Cookie: cookie })).text();
  assert.match(out, /déconnecté par WhatsApp/);
  assert.match(out, /401: &lt;gone&gt;/);
  assert.match(out, /Relier avec un nouveau QR/);
  await postForm("/admin/whatsapp/relink", { csrf: "bad" }, { Cookie: cookie });
  assert.doesNotMatch(await (await get("/admin/whatsapp", { Cookie: cookie })).text(), /class="qr"><svg/, "CSRF checked");
  assert.equal((await postForm("/admin/whatsapp/relink", { csrf }, { Cookie: cookie })).status, 303);
  assert.match(await (await get("/admin/whatsapp", { Cookie: cookie })).text(), /class="qr"><svg/);
  const revoke = await postForm("/admin/revoke", { csrf }, { Cookie: cookie });
  assert.equal(revoke.status, 303);
  assert.equal((await mcp(t2.access_token, "tools/list")).status, 401);
});

test("signed media links", async () => {
  const dir = join(DATA, "whatsapp", "media");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "photo.jpg");
  writeFileSync(f, "jpegdata");
  const link = new URL(gw.fileLink(f));
  const okRes = await get(link.pathname + link.search);
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "jpegdata");
  const sig = link.searchParams.get("sig")!;
  link.searchParams.set("sig", (sig[0] === "x" ? "y" : "x") + sig.slice(1)); // always a different signature
  assert.equal((await get(link.pathname + link.search)).status, 403);
  assert.throws(() => gw.fileLink(join(DATA, "oauth", "oauth.db")));
  const forged = Buffer.from("../oauth/oauth.db").toString("base64url");
  assert.equal((await get(`/files/${forged}?exp=${Date.now() + 1000}&sig=abc`)).status, 403);
});

test("admin pages need a session; login is rate limited", async () => {
  const r = await get("/admin");
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location")!, /^\/login/);
  assert.equal((await get("/login?next=//evil.example")).status, 200);
  let last = 0;
  for (let i = 0; i < 7; i++) last = (await postForm("/login", { username: "x", password: "y", totp: "000000" })).status;
  assert.equal(last, 429);
});
