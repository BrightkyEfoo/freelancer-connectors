#!/usr/bin/env node
/**
 * One-time LinkedIn sign-in. Opens the browser, receives the OAuth callback on
 * localhost, exchanges the code for a token and stores it locally.
 *
 * Needs LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET (env or a .env file here).
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fetchUserInfo } from "./linkedin.js";
import { saveToken } from "./store.js";

function loadDotEnv() {
  const file = new URL("../.env", import.meta.url);
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

const CLIENT_ID = process.env.LINKEDIN_CLIENT_ID;
const CLIENT_SECRET = process.env.LINKEDIN_CLIENT_SECRET;
const PORT = Number(process.env.LINKEDIN_REDIRECT_PORT ?? 8765);
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const SCOPES = ["openid", "profile", "email", "w_member_social"];

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing LINKEDIN_CLIENT_ID or LINKEDIN_CLIENT_SECRET. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const authUrl =
  "https://www.linkedin.com/oauth/v2/authorization?" +
  new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state,
    scope: SCOPES.join(" "),
  });

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
  } catch {
    /* the URL is printed anyway */
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", REDIRECT_URI);
  if (url.pathname !== "/callback") {
    res.writeHead(404).end();
    return;
  }
  const done = (status: number, msg: string) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<html><body style="font-family:sans-serif;padding:2rem"><h2>${msg}</h2>You can close this tab.</body></html>`);
  };
  try {
    if (url.searchParams.get("error")) throw new Error(url.searchParams.get("error_description") ?? "Access denied");
    if (url.searchParams.get("state") !== state) throw new Error("State mismatch, try again.");
    const code = url.searchParams.get("code");
    if (!code) throw new Error("No code in the callback.");

    const tokenRes = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID!,
        client_secret: CLIENT_SECRET!,
      }),
    });
    if (!tokenRes.ok) throw new Error(`Token exchange failed: ${await tokenRes.text()}`);
    const tok = (await tokenRes.json()) as { access_token: string; expires_in: number; scope?: string };

    const me = await fetchUserInfo(tok.access_token);
    const file = await saveToken({
      access_token: tok.access_token,
      expires_at: Date.now() + tok.expires_in * 1000,
      scope: tok.scope ?? SCOPES.join(" "),
      person_urn: `urn:li:person:${me.sub}`,
      name: me.name,
      email: me.email,
    });
    const days = Math.round(tok.expires_in / 86400);
    console.log(`Connected as ${me.name ?? me.sub}. Token saved to ${file} (valid ${days} days).`);
    if (!(tok.scope ?? "").includes("w_member_social")) {
      console.warn("Warning: the token has no w_member_social scope. Add the 'Share on LinkedIn' product to the app.");
    }
    done(200, `Connected as ${me.name ?? me.sub}`);
    setTimeout(() => process.exit(0), 300);
  } catch (err: any) {
    console.error(err?.message ?? err);
    done(400, `Error: ${err?.message ?? err}`);
    setTimeout(() => process.exit(1), 300);
  }
});

server.listen(PORT, () => {
  console.log(`Opening LinkedIn sign-in. If the browser does not open, visit:\n${authUrl}\n`);
  openBrowser(authUrl);
});
