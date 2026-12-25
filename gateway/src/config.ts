import { join } from "node:path";
import { homedir } from "node:os";

export interface Config {
  publicUrl: URL; // e.g. https://mcp.example.com (no trailing slash)
  mcpUrl: URL; // publicUrl + /mcp
  port: number;
  host: string;
  dataDir: string;
  tmpDir: string;
  oauthDbPath: string;
  whatsappMediaDir: string;
  admin: { username: string; passwordHash: string; totpSecret: string };
  sessionSecret: string;
  bridge: { url: string; token: string } | null;
  linkedin: { clientId: string; clientSecret: string } | null;
  facebook: { appId: string; appSecret: string; configId?: string } | null;
  privacyContact: string | null;
  mediaMaxBytes: number;
  extraRedirectUris: string[];
  trustProxy: string | number | boolean;
  accessTokenTtl: number; // seconds
  refreshTokenTtl: number; // seconds
  /** E-mail alert when WhatsApp is down (Resend). Null = disabled. */
  alerts: { resendApiKey: string; to: string; from: string } | null;
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = need(env, "PUBLIC_URL").replace(/\/+$/, "");
  const publicUrl = new URL(raw);
  if (publicUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(publicUrl.hostname)) {
    throw new Error("PUBLIC_URL must be https (http is only allowed for localhost tests)");
  }
  const dataDir = env.FREELANCER_CONNECTORS_DIR ?? join(homedir(), ".config", "freelancer-connectors");
  const sessionSecret = need(env, "SESSION_SECRET");
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters (npm run secret -w gateway)");
  const passwordHash = need(env, "ADMIN_PASSWORD_HASH");
  if (!passwordHash.startsWith("scrypt:")) throw new Error("ADMIN_PASSWORD_HASH must come from `npm run hash-password -w gateway`");
  const trust = env.TRUST_PROXY ?? "loopback, linklocal, uniquelocal";
  return {
    publicUrl,
    mcpUrl: new URL(raw + "/mcp"),
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    dataDir,
    tmpDir: join(dataDir, "tmp"),
    oauthDbPath: join(dataDir, "oauth", "oauth.db"),
    whatsappMediaDir: join(dataDir, "whatsapp", "media"),
    admin: { username: need(env, "ADMIN_USERNAME"), passwordHash, totpSecret: need(env, "ADMIN_TOTP_SECRET") },
    sessionSecret,
    bridge: env.BRIDGE_TOKEN ? { url: (env.BRIDGE_URL ?? "http://whatsapp-bridge:8766").replace(/\/+$/, ""), token: env.BRIDGE_TOKEN } : null,
    linkedin:
      env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET
        ? { clientId: env.LINKEDIN_CLIENT_ID, clientSecret: env.LINKEDIN_CLIENT_SECRET }
        : null,
    facebook:
      env.FACEBOOK_APP_ID?.trim() && env.FACEBOOK_APP_SECRET?.trim()
        ? {
            appId: env.FACEBOOK_APP_ID.trim(),
            appSecret: env.FACEBOOK_APP_SECRET.trim(),
            configId: env.FACEBOOK_LOGIN_CONFIG_ID?.trim() || undefined,
          }
        : null,
    privacyContact: env.PRIVACY_CONTACT?.trim() || null,
    mediaMaxBytes: Number(env.MEDIA_MAX_MB ?? 300) * 1024 * 1024,
    extraRedirectUris: (env.ALLOWED_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    trustProxy: /^\d+$/.test(trust) ? Number(trust) : trust === "true" ? true : trust === "false" ? false : trust,
    accessTokenTtl: Number(env.ACCESS_TOKEN_TTL ?? 3600),
    refreshTokenTtl: Number(env.REFRESH_TOKEN_TTL ?? 30 * 86400),
    alerts:
      env.RESEND_API_KEY?.trim() && env.ALERT_EMAIL_TO?.trim() && env.ALERT_EMAIL_FROM?.trim()
        ? { resendApiKey: env.RESEND_API_KEY.trim(), to: env.ALERT_EMAIL_TO.trim(), from: env.ALERT_EMAIL_FROM.trim() }
        : null,
  };
}
