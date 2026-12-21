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
import { exchangeLinkedInCode, linkedInAuthUrl } from "./oauth.js";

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

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing LINKEDIN_CLIENT_ID or LINKEDIN_CLIENT_SECRET. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const authUrl = linkedInAuthUrl(CLIENT_ID, REDIRECT_URI, state);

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

    const { token: t, file } = await exchangeLinkedInCode({
      code,
      redirectUri: REDIRECT_URI,
      clientId: CLIENT_ID!,
      clientSecret: CLIENT_SECRET!,
    });
    const me = { name: t.name, sub: t.person_urn };
    const tok = { expires_in: Math.round((t.expires_at - Date.now()) / 1000), scope: t.scope };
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
