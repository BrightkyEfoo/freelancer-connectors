import https from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

// Addresses a server-side fetch must never reach (SSRF): loopback, private, link-local, CGNAT, multicast, reserved, ULA...
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) addresses are judged by their IPv4 part; any other ::ffff: form is refused.
    const lower = ip.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);
    if (lower.startsWith("::ffff:")) return false;
    return !blocked.check(ip, "ipv6");
  }
  return false;
}

/** DNS lookup that refuses to hand out non-public addresses (checked at connect time, so no DNS-rebinding gap). */
function safeLookup(hostname: string, options: any, cb: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return cb(err, undefined as any);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || !addresses.length) return cb(Object.assign(new Error(`Refused: ${hostname} resolves to a private address`), { code: "EPRIVATE" }), undefined as any);
    if (options?.all) return cb(null, addresses);
    cb(null, addresses[0].address, addresses[0].family);
  });
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "video/mp4": ".mp4", "video/quicktime": ".mov", "video/3gpp": ".3gp",
  "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/aac": ".aac",
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "text/plain": ".txt", "text/csv": ".csv", "application/zip": ".zip",
};

function cleanName(name: string): string {
  const n = basename(name).normalize("NFC").replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").slice(0, 120);
  return n || "file";
}

function fileNameFor(url: URL, res: IncomingMessage): string {
  const type = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const cd = String(res.headers["content-disposition"] ?? "");
  const fromCd = cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1] ?? cd.match(/filename="?([^";]+)"?/i)?.[1];
  let name = cleanName(fromCd ? decodeURIComponent(fromCd) : decodeURIComponent(url.pathname.split("/").pop() || "file"));
  if (!extname(name) && EXT_BY_TYPE[type]) name += EXT_BY_TYPE[type];
  return name;
}

export interface Downloader {
  download(url: string): Promise<string>;
  cleanup(path: string): Promise<void>;
  purgeOld(maxAgeMs?: number): Promise<void>;
}

export function createDownloader(opts: { tmpDir: string; maxBytes: number; timeoutMs?: number; maxRedirects?: number }): Downloader {
  const tmpDir = resolve(opts.tmpDir);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const maxRedirects = opts.maxRedirects ?? 3;

  function get(url: URL): Promise<IncomingMessage> {
    return new Promise((ok, fail) => {
      const req = https.get(url, { lookup: safeLookup as any, timeout: timeoutMs, headers: { "User-Agent": "brightky-connectors/1.0" } }, ok);
      req.on("timeout", () => req.destroy(new Error("Download timed out")));
      req.on("error", fail);
    });
  }

  async function download(input: string): Promise<string> {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new Error(`Not a valid URL: ${input}`);
    }
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:") throw new Error("Only https:// links are accepted.");
      if (url.username || url.password) throw new Error("Links with credentials are not accepted.");
      if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, ""))) {
        throw new Error("Links to private addresses are not accepted.");
      }
      const res = await get(url);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hop >= maxRedirects) throw new Error("Too many redirects.");
        url = new URL(res.headers.location, url);
        continue;
      }
      if (status !== 200) {
        res.resume();
        throw new Error(`Download failed: HTTP ${status} for ${url.host}`);
      }
      const declared = Number(res.headers["content-length"] ?? 0);
      if (declared > opts.maxBytes) {
        res.destroy();
        throw new Error(`File too large (${Math.round(declared / 1048576)} MB, max ${Math.round(opts.maxBytes / 1048576)} MB).`);
      }
      const dir = join(tmpDir, randomUUID());
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, fileNameFor(url, res));
      await new Promise<void>((ok, fail) => {
        let size = 0;
        const out = createWriteStream(path, { mode: 0o600 });
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) res.destroy(new Error(`File too large (max ${Math.round(opts.maxBytes / 1048576)} MB).`));
        });
        res.on("error", (e) => { out.destroy(); fail(e); });
        out.on("error", fail);
        out.on("finish", ok);
        res.pipe(out);
      }).catch(async (e) => {
        await rm(dir, { recursive: true, force: true });
        throw e;
      });
      return path;
    }
  }

  /** Removes a downloaded file and its folder. Ignores anything outside tmpDir. */
  async function cleanup(path: string) {
    const dir = resolve(path, "..");
    if (!dir.startsWith(tmpDir + sep)) return;
    await rm(dir, { recursive: true, force: true });
  }

  async function purgeOld(maxAgeMs = 3600_000) {
    let entries: string[] = [];
    try {
      entries = await readdir(tmpDir);
    } catch {
      return;
    }
    const now = Date.now();
    for (const e of entries) {
      const p = join(tmpDir, e);
      try {
        if (now - (await stat(p)).mtimeMs > maxAgeMs) await rm(p, { recursive: true, force: true });
      } catch {}
    }
  }

  return { download, cleanup, purgeOld };
}
