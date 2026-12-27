import express, { type Request, type Response, type NextFunction } from "express";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { relative, resolve, sep, isAbsolute } from "node:path";
import QRCode from "qrcode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { registerLinkedInTools } from "linkedin-mcp/tools";
import { loadToken } from "linkedin-mcp/store";
import { linkedInAuthUrl, exchangeLinkedInCode } from "linkedin-mcp/oauth";
import { registerFacebookTools } from "facebook-mcp/tools";
import { loadAccount } from "facebook-mcp/store";
import { exchangeFacebookCode, facebookAuthUrl } from "facebook-mcp/oauth";
import { registerWhatsAppTools } from "whatsapp-mcp/tools";
import { openDb } from "whatsapp-mcp/db";
import type { Config } from "./config.js";
import { OAuthStore } from "./oauth/store.js";
import { SingleUserOAuthProvider } from "./oauth/provider.js";
import { createDownloader } from "./media.js";
import { createBridgeWatcher, resendMailer } from "./alerts.js";
import { join } from "node:path";
import { FailureLimiter, hmac, randomToken, safeEqual, sign, unsign, verifyPassword, verifyTotp } from "./security.js";
import { adminPage, consentPage, loginPage, messagePage, privacyPage, whatsappPage, type AdminView } from "./pages.js";

export const VERSION = "1.0.0";
const SESSION_TTL = 12 * 3600_000;
const FILE_LINK_TTL = 15 * 60_000;

const INSTRUCTIONS =
  "Brightky Connectors: the user's own LinkedIn profile, Facebook Pages and personal WhatsApp. " +
  "Before publishing a LinkedIn or Facebook post or status, or sending a WhatsApp message, always show the exact text (and recipient or audience) and wait for an explicit OK. " +
  "Never send bulk or unsolicited WhatsApp messages. To attach files, pass https links (media_urls / media_url).";

export function createApp(cfg: Config) {
  const store = new OAuthStore(cfg.oauthDbPath);
  const provider = new SingleUserOAuthProvider({
    store,
    mcpUrl: cfg.mcpUrl,
    extraRedirectUris: cfg.extraRedirectUris,
    accessTokenTtl: cfg.accessTokenTtl,
    refreshTokenTtl: cfg.refreshTokenTtl,
  });
  const downloader = createDownloader({ tmpDir: cfg.tmpDir, maxBytes: cfg.mediaMaxBytes });
  const waDb = cfg.bridge ? openDb() : null;
  const secure = cfg.publicUrl.protocol === "https:";
  const SESSION_COOKIE = secure ? "__Host-fc_session" : "fc_session";
  const ipLimiter = new FailureLimiter(5, 15 * 60_000);
  const globalLimiter = new FailureLimiter(30, 15 * 60_000);
  const linkedInStates = new Map<string, number>();
  const facebookStates = new Map<string, number>();
  let lastTotpStep = 0;

  const app = express();
  app.set("trust proxy", cfg.trustProxy);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    next();
  });

  // ---------- OAuth authorization server + metadata ----------
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: cfg.publicUrl,
      resourceServerUrl: cfg.mcpUrl,
      resourceName: "Brightky Connectors",
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    })
  );
  // Some clients look for the protected resource metadata at the root.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json({ resource: cfg.mcpUrl.href, authorization_servers: [cfg.publicUrl.href], resource_name: "Brightky Connectors" });
  });

  // ---------- browser session (admin) ----------
  const form = express.urlencoded({ extended: false, limit: "16kb" });

  function cookies(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function session(req: Request): { sid: string } | null {
    const s = unsign<{ sid: string; exp: number }>(cfg.sessionSecret, cookies(req)[SESSION_COOKIE]);
    return s && s.exp > Date.now() ? { sid: s.sid } : null;
  }
  const csrfFor = (sid: string) => hmac(cfg.sessionSecret, "csrf:" + sid);
  function checkCsrf(req: Request): boolean {
    const s = session(req);
    return !!s && typeof req.body?.csrf === "string" && safeEqual(req.body.csrf, csrfFor(s.sid));
  }
  function setCookie(res: Response, name: string, value: string, maxAgeMs: number) {
    res.append(
      "Set-Cookie",
      `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`
    );
  }
  const safeNext = (n: unknown) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") && !n.includes("\\") ? n : "/admin");
  function requireSession(req: Request, res: Response, next: NextFunction) {
    if (session(req)) return next();
    res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  const html = (res: Response, body: string, status = 200) => res.status(status).type("html").setHeader("Cache-Control", "no-store").send(body);

  app.get("/", (_req, res) => res.redirect(302, "/admin"));
  app.get("/healthz", (_req, res) => res.json({ ok: true, version: VERSION }));

  // Public: Meta asks for a privacy policy and data deletion instructions before an app goes live.
  app.get("/privacy", (_req, res) => html(res, privacyPage(cfg.privacyContact)));

  app.get("/login", (req, res) => html(res, loginPage({ next: safeNext(req.query.next) })));
  app.post("/login", form, (req, res) => {
    const ip = req.ip ?? "unknown";
    const next = safeNext(req.body?.next);
    if (ipLimiter.blocked(ip) || globalLimiter.blocked("all")) {
      return html(res, loginPage({ next, error: "Trop de tentatives. Réessaie dans 15 minutes." }), 429);
    }
    const { username = "", password = "", totp = "" } = req.body ?? {};
    const userOk = safeEqual(String(username), cfg.admin.username);
    const passOk = verifyPassword(String(password), cfg.admin.passwordHash);
    const step = verifyTotp(cfg.admin.totpSecret, String(totp));
    if (!userOk || !passOk || step === null || step <= lastTotpStep) {
      ipLimiter.fail(ip);
      globalLimiter.fail("all");
      console.warn(`[login] failed attempt from ${ip}`);
      return html(res, loginPage({ next, error: "Identifiants ou code incorrects." }), 401);
    }
    lastTotpStep = step;
    ipLimiter.reset(ip);
    setCookie(res, SESSION_COOKIE, sign(cfg.sessionSecret, { sid: randomToken(18), exp: Date.now() + SESSION_TTL }), SESSION_TTL);
    console.log(`[login] admin logged in from ${ip}`);
    res.redirect(303, next);
  });
  app.post("/logout", form, (req, res) => {
    if (checkCsrf(req)) setCookie(res, SESSION_COOKIE, "", 0);
    res.redirect(303, "/login");
  });

  // ---------- consent (end of the OAuth authorize step) ----------
  app.get("/consent", requireSession, (req, res) => {
    const id = String(req.query.req ?? "");
    const p = store.getPending(id);
    if (!p) return html(res, messagePage("Demande expirée", "Relance la connexion depuis Claude."), 400);
    const client = store.getClient(p.client_id);
    html(
      res,
      consentPage({
        reqId: id,
        csrf: csrfFor(session(req)!.sid),
        clientName: client?.client_name ?? "Un client MCP",
        redirectHost: new URL(p.redirect_uri).host,
      })
    );
  });
  app.post("/consent", form, (req, res) => {
    if (!checkCsrf(req)) return html(res, messagePage("Session expirée", "Reconnecte-toi puis relance depuis Claude."), 403);
    try {
      const id = String(req.body.req ?? "");
      if (req.body.action === "approve") {
        const url = provider.approve(id);
        console.log(`[oauth] access approved for ${new URL(url).host}`);
        return res.redirect(303, url);
      }
      return res.redirect(303, provider.deny(id));
    } catch (e: any) {
      return html(res, messagePage("Erreur", e?.message ?? String(e)), 400);
    }
  });

  // ---------- admin ----------
  async function bridgeCall(path: string, body?: unknown) {
    if (!cfg.bridge) throw new Error("BRIDGE_TOKEN not set");
    const r = await fetch(cfg.bridge.url + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${cfg.bridge.token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await r.json()) as any;
    if (!r.ok) throw new Error(data?.error ?? `bridge HTTP ${r.status}`);
    return data;
  }

  app.get("/admin", requireSession, async (req, res) => {
    const t = await loadToken();
    const fb = await loadAccount();
    let whatsapp: AdminView["whatsapp"] = { enabled: !!cfg.bridge };
    if (cfg.bridge) {
      try {
        const s = await bridgeCall("/status");
        whatsapp = { enabled: true, state: s.state, me: s.me, startedAt: s.started_at, revision: s.revision };
      } catch (e: any) {
        whatsapp = { enabled: true, error: e?.message ?? String(e) };
      }
    }
    const flash = { linkedin: "LinkedIn connecté.", facebook: "Facebook connecté.", revoked: "Toutes les apps ont été déconnectées." }[String(req.query.ok ?? "")];
    html(
      res,
      adminPage({
        csrf: csrfFor(session(req)!.sid),
        flash,
        linkedin: {
          configured: !!cfg.linkedin,
          name: t?.name,
          days: t ? Math.floor((t.expires_at - Date.now()) / 86400000) : undefined,
        },
        facebook: { configured: !!cfg.facebook, pages: fb?.pages.map((p) => p.name) },
        whatsapp,
        sessions: store.sessions(),
      })
    );
  });

  app.post("/admin/revoke", form, (req, res) => {
    if (!checkCsrf(req)) return res.redirect(303, "/admin");
    store.revokeAll();
    console.log("[oauth] all tokens revoked from admin");
    res.redirect(303, "/admin?ok=revoked");
  });

  const linkedInRedirect = new URL("/admin/linkedin/callback", cfg.publicUrl).href;
  app.get("/admin/linkedin/connect", requireSession, (_req, res) => {
    if (!cfg.linkedin) return html(res, messagePage("LinkedIn non configuré", "Ajoute LINKEDIN_CLIENT_ID et LINKEDIN_CLIENT_SECRET dans .env."), 500);
    const now = Date.now();
    for (const [k, exp] of linkedInStates) if (exp < now) linkedInStates.delete(k);
    const state = randomToken(18);
    linkedInStates.set(state, now + 10 * 60_000);
    res.redirect(302, linkedInAuthUrl(cfg.linkedin.clientId, linkedInRedirect, state));
  });
  app.get("/admin/linkedin/callback", requireSession, async (req, res) => {
    const state = String(req.query.state ?? "");
    const exp = linkedInStates.get(state);
    linkedInStates.delete(state);
    if (!exp || exp < Date.now()) return html(res, messagePage("Lien expiré", "Relance la connexion LinkedIn.", { href: "/admin", label: "Retour" }), 400);
    if (req.query.error) return html(res, messagePage("LinkedIn a refusé", String(req.query.error_description ?? req.query.error), { href: "/admin", label: "Retour" }), 400);
    try {
      const { token } = await exchangeLinkedInCode({
        code: String(req.query.code ?? ""),
        redirectUri: linkedInRedirect,
        clientId: cfg.linkedin!.clientId,
        clientSecret: cfg.linkedin!.clientSecret,
      });
      console.log(`[linkedin] connected as ${token.name ?? token.person_urn}`);
      res.redirect(303, "/admin?ok=linkedin");
    } catch (e: any) {
      html(res, messagePage("Échec de la connexion LinkedIn", e?.message ?? String(e), { href: "/admin", label: "Retour" }), 502);
    }
  });

  const facebookRedirect = new URL("/admin/facebook/callback", cfg.publicUrl).href;
  app.get("/admin/facebook/connect", requireSession, (_req, res) => {
    if (!cfg.facebook) return html(res, messagePage("Facebook non configuré", "Ajoute FACEBOOK_APP_ID et FACEBOOK_APP_SECRET dans .env."), 500);
    const now = Date.now();
    for (const [k, exp] of facebookStates) if (exp < now) facebookStates.delete(k);
    const state = randomToken(18);
    facebookStates.set(state, now + 10 * 60_000);
    res.redirect(302, facebookAuthUrl({ appId: cfg.facebook.appId, configId: cfg.facebook.configId, redirectUri: facebookRedirect, state }));
  });
  app.get("/admin/facebook/callback", requireSession, async (req, res) => {
    const back = { href: "/admin", label: "Retour" };
    const state = String(req.query.state ?? "");
    const exp = facebookStates.get(state);
    facebookStates.delete(state);
    if (!cfg.facebook || !exp || exp < Date.now()) return html(res, messagePage("Lien expiré", "Relance la connexion Facebook.", back), 400);
    if (req.query.error) return html(res, messagePage("Facebook a refusé", String(req.query.error_description ?? req.query.error), back), 400);
    try {
      const account = await exchangeFacebookCode({
        code: String(req.query.code ?? ""),
        redirectUri: facebookRedirect,
        appId: cfg.facebook.appId,
        appSecret: cfg.facebook.appSecret,
      });
      console.log(`[facebook] connected, ${account.pages.length} page(s)`);
      res.redirect(303, "/admin?ok=facebook");
    } catch (e: any) {
      html(res, messagePage("Échec de la connexion Facebook", e?.message ?? String(e), back), 502);
    }
  });

  async function renderWhatsApp(req: Request, res: Response, extra: { pairCode?: string; error?: string } = {}) {
    const csrf = csrfFor(session(req)!.sid);
    try {
      const s = await bridgeCall("/status");
      let qrSvg: string | undefined;
      if (s.state !== "connected") {
        const q = await bridgeCall("/qr");
        if (q.qr) qrSvg = await QRCode.toString(q.qr, { type: "svg", margin: 1, color: { dark: "#0E1330", light: "#FFFFFF" } });
      }
      html(res, whatsappPage({ csrf, state: s.state, me: s.me, lastError: s.last_error, qrSvg, ...extra }));
    } catch (e: any) {
      html(res, whatsappPage({ csrf, state: "injoignable", error: e?.message ?? String(e) }), 502);
    }
  }
  app.get("/admin/whatsapp", requireSession, (req, res) => renderWhatsApp(req, res));
  // relink: new QR code; reconnect: same session again.
  for (const action of ["relink", "reconnect"] as const) {
    app.post(`/admin/whatsapp/${action}`, form, async (req, res) => {
      if (!checkCsrf(req)) return res.redirect(303, "/admin/whatsapp");
      try {
        await bridgeCall(`/${action}`, {});
        console.log(`[whatsapp] ${action} asked from admin`);
        res.redirect(303, "/admin/whatsapp");
      } catch (e: any) {
        await renderWhatsApp(req, res, { error: e?.message ?? String(e) });
      }
    });
  }
  app.post("/admin/whatsapp/pair", form, async (req, res) => {
    if (!checkCsrf(req)) return res.redirect(303, "/admin/whatsapp");
    try {
      const { code } = await bridgeCall("/pair", { phone: String(req.body.phone ?? "") });
      await renderWhatsApp(req, res, { pairCode: code });
    } catch (e: any) {
      await renderWhatsApp(req, res, { error: e?.message ?? String(e) });
    }
  });

  // ---------- temporary download links for received WhatsApp media ----------
  const mediaRoot = resolve(cfg.whatsappMediaDir);
  function fileLink(path: string): string {
    const rel = relative(mediaRoot, resolve(path));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("File is outside the media folder");
    const id = Buffer.from(rel).toString("base64url");
    const exp = Date.now() + FILE_LINK_TTL;
    return new URL(`/files/${id}?exp=${exp}&sig=${hmac(cfg.sessionSecret, `file:${id}:${exp}`)}`, cfg.publicUrl).href;
  }
  app.get("/files/:id", (req, res) => {
    const id = req.params.id;
    const exp = Number(req.query.exp);
    const sig = String(req.query.sig ?? "");
    if (!exp || exp < Date.now() || !safeEqual(sig, hmac(cfg.sessionSecret, `file:${id}:${exp}`))) return res.status(403).send("Link expired or invalid");
    try {
      const real = realpathSync(resolve(mediaRoot, Buffer.from(id, "base64url").toString()));
      if (!real.startsWith(realpathSync(mediaRoot) + sep)) return res.status(403).send("Forbidden");
      res.setHeader("Cache-Control", "private, no-store");
      res.download(real);
    } catch {
      res.status(404).send("Not found");
    }
  });

  // ---------- MCP endpoint (stateless Streamable HTTP) ----------
  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(cfg.mcpUrl),
    expectedResource: cfg.mcpUrl,
  });
  const media = { resolveMediaUrl: downloader.download, cleanupMedia: downloader.cleanup, allowLocalPaths: false };

  function buildMcpServer() {
    const server = new McpServer({ name: "brightky-connectors", version: VERSION }, { instructions: INSTRUCTIONS });
    registerLinkedInTools(server, media);
    if (cfg.facebook) registerFacebookTools(server, media);
    if (cfg.bridge && waDb) {
      registerWhatsAppTools(server, { ...media, bridgeUrl: cfg.bridge.url, bridgeToken: cfg.bridge.token, db: waDb, fileLink });
    }
    return server;
  }

  app.post(cfg.mcpUrl.pathname, bearer, express.json({ limit: "4mb" }), async (req, res) => {
    const server = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("[mcp]", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const notAllowed = (_req: Request, res: Response) =>
    res.status(405).setHeader("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null });
  app.get(cfg.mcpUrl.pathname, bearer, notAllowed);
  app.delete(cfg.mcpUrl.pathname, bearer, notAllowed);

  // ---------- housekeeping ----------
  const timer = setInterval(() => {
    store.purgeExpired();
    downloader.purgeOld().catch(() => {});
  }, 10 * 60_000);
  timer.unref();

  let stopWatcher: (() => void) | undefined;
  async function init() {
    if (cfg.bridge && cfg.alerts) {
      const watcher = createBridgeWatcher({
        probe: () => bridgeCall("/status"),
        mail: resendMailer(cfg.alerts),
        statePath: join(cfg.dataDir, "alerts", "state.json"),
        publicUrl: cfg.publicUrl.origin,
        log: (...a) => console.warn(...a),
      });
      stopWatcher = watcher.start();
    }
    await mkdir(cfg.tmpDir, { recursive: true, mode: 0o700 });
    await mkdir(cfg.whatsappMediaDir, { recursive: true, mode: 0o700 }).catch(() => {});
    await downloader.purgeOld();
  }

  function close() {
    clearInterval(timer);
    stopWatcher?.();
    store.db.close();
    waDb?.close();
  }

  return { app, provider, store, init, close, fileLink };
}
