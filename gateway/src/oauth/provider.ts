import type { Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthStore } from "./store.js";
import { randomToken, sha256 } from "../security.js";

/** Redirect URIs a client may register: Claude's hosted callbacks, loopback (Claude Code / Desktop), and any extra ones from config. */
export const CLAUDE_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

export function isAllowedRedirectUri(uri: string, extra: string[] = []): boolean {
  if (CLAUDE_CALLBACKS.includes(uri) || extra.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  // Native/CLI clients: http loopback on any port (RFC 8252 §7.3). No userinfo, no fragment.
  return (
    u.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
    !u.username &&
    !u.password &&
    !u.hash
  );
}

const MAX_CLIENTS = 200;
const PENDING_TTL = 10 * 60_000;
const CODE_TTL = 5 * 60_000;

export interface ProviderOptions {
  store: OAuthStore;
  mcpUrl: URL;
  extraRedirectUris?: string[];
  accessTokenTtl?: number; // seconds
  refreshTokenTtl?: number; // seconds
}

/**
 * Single-user OAuth 2.1 authorization server.
 * authorize() parks the request and sends the browser to /consent, where the admin must be logged in
 * (password + TOTP) and approve. Everything else (PKCE check, client auth, rate limits) is done by the SDK handlers.
 */
export class SingleUserOAuthProvider implements OAuthServerProvider {
  readonly store: OAuthStore;
  private mcpUrl: URL;
  private extra: string[];
  private accessTtl: number;
  private refreshTtl: number;

  constructor(o: ProviderOptions) {
    this.store = o.store;
    this.mcpUrl = o.mcpUrl;
    this.extra = o.extraRedirectUris ?? [];
    this.accessTtl = o.accessTokenTtl ?? 3600;
    this.refreshTtl = o.refreshTokenTtl ?? 30 * 86400;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.store.getClient(id),
      registerClient: (client) => {
        const uris = (client.redirect_uris ?? []).map(String);
        if (!uris.length) throw new InvalidClientMetadataError("redirect_uris is required");
        const bad = uris.filter((u) => !isAllowedRedirectUri(u, this.extra));
        if (bad.length) throw new InvalidClientMetadataError(`redirect_uri not allowed on this server: ${bad.join(", ")}`);
        this.store.pruneUnusedClients();
        if (this.store.countClients() >= MAX_CLIENTS) throw new InvalidClientMetadataError("Too many registered clients");
        const c = client as Partial<OAuthClientInformationFull>;
        const full = {
          ...client,
          client_id: c.client_id ?? crypto.randomUUID(),
          client_id_issued_at: c.client_id_issued_at ?? Math.floor(Date.now() / 1000),
        } as OAuthClientInformationFull;
        this.store.saveClient(full);
        return full;
      },
    };
  }

  /** The only resource this server issues tokens for is its own /mcp endpoint. */
  private checkResource(resource?: URL): string {
    if (!resource) return this.mcpUrl.href;
    const norm = (s: string) => s.replace(/#.*$/, "").replace(/\/$/, "");
    if (norm(resource.href) !== norm(this.mcpUrl.href)) throw new InvalidTargetError(`Unknown resource ${resource.href}`);
    return this.mcpUrl.href;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.checkResource(params.resource);
    this.store.purgeExpired();
    const id = randomToken(18);
    this.store.savePending({
      id,
      client_id: client.client_id,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      state: params.state ?? null,
      scopes: (params.scopes ?? []).join(" "),
      resource,
      expires_at: Date.now() + PENDING_TTL,
    });
    res.redirect(302, `/consent?req=${encodeURIComponent(id)}`);
  }

  /** Called by the consent page once the admin approved. Returns the redirect URL with the code. */
  approve(pendingId: string): string {
    const p = this.store.getPending(pendingId);
    if (!p) throw new Error("This authorization request expired. Start the connection again from Claude.");
    this.store.deletePending(pendingId);
    const code = randomToken(32);
    this.store.saveCode(sha256(code), {
      client_id: p.client_id,
      redirect_uri: p.redirect_uri,
      code_challenge: p.code_challenge,
      scopes: p.scopes,
      resource: p.resource,
      expires_at: Date.now() + CODE_TTL,
    });
    const url = new URL(p.redirect_uri);
    url.searchParams.set("code", code);
    if (p.state) url.searchParams.set("state", p.state);
    return url.href;
  }

  deny(pendingId: string): string {
    const p = this.store.getPending(pendingId);
    if (!p) throw new Error("This authorization request expired.");
    this.store.deletePending(pendingId);
    const url = new URL(p.redirect_uri);
    url.searchParams.set("error", "access_denied");
    if (p.state) url.searchParams.set("state", p.state);
    return url.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.store.getCode(sha256(code));
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const row = this.store.takeCode(sha256(code));
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    if (resource) this.checkResource(resource);
    this.store.touchClient(client.client_id);
    return this.issue(client.client_id, row.scopes, row.resource, randomToken(12));
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const hash = sha256(refreshToken);
    const row = this.store.getToken(hash);
    if (!row || row.kind !== "refresh" || row.client_id !== client.client_id) throw new InvalidGrantError("Invalid or expired refresh token");
    if (resource) this.checkResource(resource);
    // Rotation: the old refresh token dies, and so do the access tokens of this family.
    this.store.revokeFamily(row.family);
    this.store.touchClient(client.client_id);
    return this.issue(client.client_id, row.scopes, row.resource, row.family);
  }

  private issue(clientId: string, scopes: string, resource: string, family: string): OAuthTokens {
    const now = Date.now();
    const access = "fca_" + randomToken(32);
    const refresh = "fcr_" + randomToken(32);
    this.store.saveToken({ hash: sha256(access), kind: "access", client_id: clientId, scopes, resource, family, expires_at: now + this.accessTtl * 1000, created_at: now });
    this.store.saveToken({ hash: sha256(refresh), kind: "refresh", client_id: clientId, scopes, resource, family, expires_at: now + this.refreshTtl * 1000, created_at: now });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: this.accessTtl,
      refresh_token: refresh,
      ...(scopes ? { scope: scopes } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.store.getToken(sha256(token));
    if (!row || row.kind !== "access") throw new InvalidTokenError("Invalid or expired token");
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes ? row.scopes.split(" ") : [],
      expiresAt: Math.floor(row.expires_at / 1000),
      resource: new URL(row.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, req: OAuthTokenRevocationRequest): Promise<void> {
    const row = this.store.getToken(sha256(req.token));
    if (row && row.client_id === client.client_id) this.store.revokeFamily(row.family);
  }
}
