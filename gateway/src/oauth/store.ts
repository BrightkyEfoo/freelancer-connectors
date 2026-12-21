import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface PendingRequest {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  scopes: string;
  resource: string;
  expires_at: number;
}

export interface CodeRow {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string;
  resource: string;
  expires_at: number;
}

export interface TokenRow {
  hash: string;
  kind: "access" | "refresh";
  client_id: string;
  scopes: string;
  resource: string;
  family: string;
  expires_at: number;
  created_at: number;
}

/** SQLite store for the OAuth server. Codes and tokens are only stored as SHA-256 hashes. */
export class OAuthStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
        state TEXT, scopes TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
        scopes TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, scopes TEXT NOT NULL,
        resource TEXT NOT NULL, family TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tokens_family ON tokens(family);
    `);
  }

  purgeExpired(now = Date.now()) {
    for (const t of ["pending", "codes", "tokens"]) this.db.prepare(`DELETE FROM ${t} WHERE expires_at < ?`).run(now);
  }

  // clients
  getClient(id: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare(`SELECT data FROM clients WHERE client_id = ?`).get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  saveClient(c: OAuthClientInformationFull) {
    this.db.prepare(`INSERT OR REPLACE INTO clients (client_id, data, created_at) VALUES (?, ?, ?)`).run(c.client_id, JSON.stringify(c), Date.now());
  }
  countClients(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM clients`).get() as { n: number }).n;
  }
  /** Drops registered clients that never got a token and are older than a day (keeps DCR spam bounded). */
  pruneUnusedClients(now = Date.now()) {
    this.db.prepare(`DELETE FROM clients WHERE last_used_at IS NULL AND created_at < ?`).run(now - 86400000);
  }
  touchClient(id: string) {
    this.db.prepare(`UPDATE clients SET last_used_at = ? WHERE client_id = ?`).run(Date.now(), id);
  }

  // pending authorization requests
  savePending(p: PendingRequest) {
    this.db
      .prepare(`INSERT INTO pending VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(p.id, p.client_id, p.redirect_uri, p.code_challenge, p.state, p.scopes, p.resource, p.expires_at);
  }
  getPending(id: string): PendingRequest | undefined {
    const row = this.db.prepare(`SELECT * FROM pending WHERE id = ? AND expires_at > ?`).get(id, Date.now()) as unknown as PendingRequest | undefined;
    return row;
  }
  deletePending(id: string) {
    this.db.prepare(`DELETE FROM pending WHERE id = ?`).run(id);
  }

  // authorization codes
  saveCode(hash: string, c: CodeRow) {
    this.db
      .prepare(`INSERT INTO codes VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(hash, c.client_id, c.redirect_uri, c.code_challenge, c.scopes, c.resource, c.expires_at);
  }
  getCode(hash: string): CodeRow | undefined {
    return this.db.prepare(`SELECT * FROM codes WHERE hash = ? AND expires_at > ?`).get(hash, Date.now()) as unknown as CodeRow | undefined;
  }
  /** Single use: returns the code and deletes it in one step. */
  takeCode(hash: string): CodeRow | undefined {
    const row = this.getCode(hash);
    const res = this.db.prepare(`DELETE FROM codes WHERE hash = ?`).run(hash);
    return res.changes ? row : undefined;
  }

  // tokens
  saveToken(t: TokenRow) {
    this.db
      .prepare(`INSERT INTO tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.hash, t.kind, t.client_id, t.scopes, t.resource, t.family, t.expires_at, t.created_at);
  }
  getToken(hash: string): TokenRow | undefined {
    return this.db.prepare(`SELECT * FROM tokens WHERE hash = ? AND expires_at > ?`).get(hash, Date.now()) as unknown as TokenRow | undefined;
  }
  deleteToken(hash: string): boolean {
    return this.db.prepare(`DELETE FROM tokens WHERE hash = ?`).run(hash).changes > 0;
  }
  revokeFamily(family: string) {
    this.db.prepare(`DELETE FROM tokens WHERE family = ?`).run(family);
  }
  revokeAll() {
    this.db.exec(`DELETE FROM tokens; DELETE FROM codes; DELETE FROM pending;`);
  }
  /** One line per connected app (token family), for the admin page. */
  sessions(): { family: string; client_id: string; client_name: string | null; created_at: number; expires_at: number }[] {
    const rows = this.db
      .prepare(
        `SELECT t.family, t.client_id, min(t.created_at) AS created_at, max(t.expires_at) AS expires_at, c.data
         FROM tokens t LEFT JOIN clients c ON c.client_id = t.client_id
         GROUP BY t.family ORDER BY created_at DESC`
      )
      .all() as any[];
    return rows.map((r) => ({
      family: r.family,
      client_id: r.client_id,
      client_name: r.data ? JSON.parse(r.data).client_name ?? null : null,
      created_at: r.created_at,
      expires_at: r.expires_at,
    }));
  }
}
