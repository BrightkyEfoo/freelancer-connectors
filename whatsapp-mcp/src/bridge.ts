#!/usr/bin/env node
/**
 * WhatsApp bridge: keeps a WhatsApp Web session open (Baileys), stores chats,
 * contacts and messages in a local SQLite file, and exposes a tiny HTTP API on
 * 127.0.0.1 so the MCP server can send messages.
 *
 *   npm run bridge                    # first run: scan the QR code
 *   npm run bridge -- --pair 237XXXX  # or link with an 8-character pairing code
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, writeFile, chmod, mkdir, rename, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import makeWASocket, {
  Browsers,
  BufferJSON,
  downloadMediaMessage,
  getContentType,
  isJidGroup,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  useSqliteAuthState,
  type Chat,
  type Contact,
  type WAMessage,
  type WASocket,
} from "baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { openDb } from "./db.js";
import { channelNameOf, createChannelNamer } from "./newsletters.js";
import { createRestartNotice } from "./restart-notice.js";
import { createConnection } from "./connection.js";
import { createStatusPublisher } from "./status.js";
import { AUTH_DB_PATH, BRIDGE_FILE, DIR } from "./paths.js";

const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT ?? 8766);
const pairIdx = process.argv.indexOf("--pair");
const PAIR_NUMBER = pairIdx > 0 ? process.argv[pairIdx + 1]?.replace(/\D/g, "") : undefined;

const db = openDb();
const logger = pino({ level: process.env.LOG_LEVEL ?? "warn" }, pino.destination(2));
const log = (...a: unknown[]) => console.log(`[${new Date().toLocaleTimeString()}]`, ...a);

// ---------- storage ----------
const upsertChat = db.prepare(`
  INSERT INTO chats (jid, name, is_group, last_ts, unread) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(jid) DO UPDATE SET
    name = COALESCE(excluded.name, chats.name),
    last_ts = MAX(COALESCE(chats.last_ts, 0), COALESCE(excluded.last_ts, 0)),
    unread = COALESCE(?, chats.unread)`);
const upsertContact = db.prepare(`
  INSERT INTO contacts (jid, lid, pn, name, notify) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(jid) DO UPDATE SET
    lid = COALESCE(excluded.lid, contacts.lid),
    pn = COALESCE(excluded.pn, contacts.pn),
    name = COALESCE(excluded.name, contacts.name),
    notify = COALESCE(excluded.notify, contacts.notify)`);
const insertMessage = db.prepare(`
  INSERT INTO messages (chat_jid, id, sender_jid, sender_name, from_me, ts, type, text, raw)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(chat_jid, id) DO UPDATE SET
    text = COALESCE(excluded.text, messages.text),
    raw = COALESCE(excluded.raw, messages.raw)`);
const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);
const bumpUnread = db.prepare(`UPDATE chats SET unread = unread + 1 WHERE jid = ?`);

const num = (v: unknown): number => (v == null ? 0 : typeof v === "number" ? v : Number(v as any));

// "Bridge restarted" message to the user's own chat: once per process, at most every 10 min.
const restartNotice = createRestartNotice({ db, revision: process.env.DEPLOY_REVISION?.trim() || undefined });
const STARTED_AT = new Date(restartNotice.startedAt).toISOString();

// Channel (@newsletter) names: looked up slowly, see newsletters.ts.
const channelNames = createChannelNamer({
  db,
  isConnected: () => connection.status().state === "connected",
  fetchName: async (jid) => channelNameOf(await connectedSocket().newsletterMetadata("jid", jid)),
  log,
});

function saveChat(c: Partial<Chat>) {
  if (!c.id || c.id === "status@broadcast") return;
  const ts = num(c.conversationTimestamp ?? c.lastMessageRecvTimestamp) || null;
  const unread = c.unreadCount == null ? null : Math.max(0, num(c.unreadCount));
  upsertChat.run(c.id, c.name ?? null, isJidGroup(c.id) ? 1 : 0, ts, unread ?? 0, unread);
  channelNames.enqueue(c.id);
}

function saveContact(c: Partial<Contact>) {
  if (!c.id) return;
  const lid = c.lid ?? (c.id.endsWith("@lid") ? c.id : null);
  const pn = c.phoneNumber ?? (c.id.endsWith("@s.whatsapp.net") ? c.id : null);
  upsertContact.run(c.id, lid, pn, c.name ?? null, c.notify ?? null);
}

function messageText(m: WAMessage): { type: string; text: string | null } | null {
  const content = normalizeMessageContent(m.message);
  if (!content) return null;
  const type = getContentType(content);
  if (!type || ["protocolMessage", "reactionMessage", "senderKeyDistributionMessage", "messageContextInfo"].includes(type))
    return null;
  const c: any = (content as any)[type];
  switch (type) {
    case "conversation":
      return { type: "text", text: content.conversation ?? "" };
    case "extendedTextMessage":
      return { type: "text", text: c?.text ?? "" };
    case "imageMessage":
      return { type: "image", text: c?.caption ? `[image] ${c.caption}` : "[image]" };
    case "videoMessage":
      return { type: "video", text: c?.caption ? `[video] ${c.caption}` : "[video]" };
    case "audioMessage":
      return { type: "audio", text: c?.ptt ? "[voice note]" : "[audio]" };
    case "documentMessage":
    case "documentWithCaptionMessage":
      return { type: "document", text: `[document] ${c?.fileName ?? c?.message?.documentMessage?.fileName ?? ""} ${c?.caption ?? ""}`.trim() };
    case "stickerMessage":
      return { type: "sticker", text: "[sticker]" };
    case "locationMessage":
      return { type: "location", text: `[location] ${c?.name ?? ""} ${c?.degreesLatitude},${c?.degreesLongitude}`.trim() };
    case "contactMessage":
      return { type: "contact", text: `[contact] ${c?.displayName ?? ""}` };
    case "pollCreationMessage":
    case "pollCreationMessageV3":
      return { type: "poll", text: `[poll] ${c?.name ?? ""}` };
    default:
      return { type, text: `[${type.replace(/Message$/, "")}]` };
  }
}

function saveMessage(m: WAMessage, live: boolean) {
  const chat = m.key.remoteJid;
  if (!chat || chat === "status@broadcast" || !m.key.id) return;
  const t = messageText(m);
  if (!t) return;
  const ts = num(m.messageTimestamp);
  const fromMe = m.key.fromMe ? 1 : 0;
  const sender = fromMe ? "me" : (m.key.participant ?? chat);
  const raw = MEDIA_TYPES.has(t.type) ? JSON.stringify(m, BufferJSON.replacer) : null;
  insertMessage.run(chat, m.key.id, sender, fromMe ? null : (m.pushName ?? null), fromMe, ts, t.type, t.text, raw);
  upsertChat.run(chat, null, isJidGroup(chat) ? 1 : 0, ts, 0, null);
  channelNames.enqueue(chat);
  // Remember the phone number behind a LID chat, and the sender's display name.
  const alt = (m.key as any).remoteJidAlt as string | undefined;
  if (alt && chat.endsWith("@lid")) upsertContact.run(chat, chat, jidNormalizedUser(alt), null, null);
  if (!fromMe && m.pushName) {
    const sj = m.key.participant ?? chat;
    upsertContact.run(sj, sj.endsWith("@lid") ? sj : null, sj.endsWith("@s.whatsapp.net") ? sj : null, null, m.pushName);
  }
  if (live && !fromMe) bumpUnread.run(chat);
}

function tx(fn: () => void) {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---------- socket ----------
async function open() {
  const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: AUTH_DB_PATH, driver: "node:sqlite" });
  const s = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    browser: Browsers.macOS("Desktop"),
    syncFullHistory: true,
    markOnlineOnConnect: false, // don't change your "online" status or notifications on the phone
  });
  s.ev.on("creds.update", () => saveCreds().catch((e: any) => log("Session not saved:", e?.message ?? e)));

  if (PAIR_NUMBER && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await s.requestPairingCode(PAIR_NUMBER);
        log(`Pairing code: ${code}  ->  WhatsApp > Linked devices > Link a device > Link with phone number instead`);
      } catch (e: any) {
        log("Could not get a pairing code:", e?.message ?? e);
      }
    }, 3000);
  }
  storeEvents(s);
  return { sock: s, close };
}

async function onOpen(s: WASocket) {
  // Tell the user, in their own chat, that the bridge restarted. Not a message to a
  // contact: outside the send queue and the daily count (`sends`).
  const notice = restartNotice.take();
  if (notice && s.user?.id) {
    setTimeout(() => {
      s.sendMessage(jidNormalizedUser(s.user!.id), { text: notice }).catch((e: any) => log("Restart notice not sent:", e?.message ?? e));
    }, 5000);
  }
  try {
    const groups = await s.groupFetchAllParticipating();
    tx(() => Object.values(groups).forEach((g) => upsertChat.run(g.id, g.subject, 1, null, 0, null)));
  } catch (e: any) {
    log("Could not fetch groups:", e?.message ?? e);
  }
  // Catch-up: stored channels still showing their id instead of a name.
  void channelNames.catchUp();
}

/** Keep the old session next to the new one (auth.db.old) rather than deleting it. */
async function archiveSession() {
  for (const suffix of ["", "-wal", "-shm"]) {
    await rm(`${AUTH_DB_PATH}.old${suffix}`, { force: true });
    await rename(AUTH_DB_PATH + suffix, `${AUTH_DB_PATH}.old${suffix}`).catch((e) => {
      if (e?.code !== "ENOENT") throw e;
    });
  }
}

const connection = createConnection({
  open,
  archiveSession,
  onOpen,
  onQr: (qr) => {
    if (PAIR_NUMBER) return;
    log("Scan this QR code: WhatsApp > Settings > Linked devices > Link a device");
    qrcode.generate(qr, { small: true });
  },
  log,
});

function storeEvents(s: WASocket) {
  s.ev.on("messaging-history.set", ({ chats, contacts, messages, lidPnMappings, progress }) => {
    tx(() => {
      chats.forEach(saveChat);
      contacts.forEach(saveContact);
      lidPnMappings?.forEach((m) => upsertContact.run(m.lid, m.lid, m.pn, null, null));
      messages.forEach((m) => saveMessage(m, false));
    });
    log(`History sync: +${messages.length} messages, ${chats.length} chats${progress != null ? ` (${progress}%)` : ""}`);
  });
  s.ev.on("chats.upsert", (cs) => tx(() => cs.forEach(saveChat)));
  s.ev.on("chats.update", (cs) => tx(() => cs.forEach(saveChat)));
  s.ev.on("contacts.upsert", (cs) => tx(() => cs.forEach(saveContact)));
  s.ev.on("contacts.update", (cs) => tx(() => cs.forEach(saveContact)));
  s.ev.on("lid-mapping.update", (m) => upsertContact.run(m.lid, m.lid, m.pn, null, null));
  s.ev.on("messages.upsert", ({ messages, type }) => tx(() => messages.forEach((m) => saveMessage(m, type === "notify"))));
}

// ---------- anti-ban safeguards ----------
const MIN_GAP_MS = Number(process.env.WHATSAPP_MIN_GAP_MS ?? 6000);
const DAILY_LIMIT = Number(process.env.WHATSAPP_DAILY_LIMIT ?? 40);
let lastSend = 0;
let queue: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const countSendsToday = db.prepare(`SELECT count(*) AS n FROM sends WHERE ts >= ?`);
const logSend = db.prepare(`INSERT INTO sends (ts, to_jid) VALUES (?, ?)`);
const knownChat = db.prepare(`
  SELECT count(*) AS n FROM messages WHERE chat_jid = ?
     OR chat_jid IN (SELECT lid FROM contacts WHERE pn = ? AND lid IS NOT NULL)
     OR chat_jid IN (SELECT pn FROM contacts WHERE lid = ? AND pn IS NOT NULL)`);

function checkLimits(to: string, allowNew: boolean) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const today = (countSendsToday.get(Math.floor(midnight.getTime() / 1000)) as any).n as number;
  if (today >= DAILY_LIMIT)
    throw new Error(`Daily safety limit reached (${DAILY_LIMIT} messages sent through Claude today). Set WHATSAPP_DAILY_LIMIT to change it.`);
  if (!isJidGroup(to) && !allowNew && !(knownChat.get(to, to, to) as any).n)
    throw new Error(
      "Safety lock: you have never exchanged messages with this number. Writing first to unknown numbers is what gets accounts banned. " +
        "If the user explicitly confirms this person expects the message, retry with allow_new_contact: true."
    );
}

/** One send at a time, spaced out. Shared by messages and statuses. */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const p = queue.then(async () => {
    const wait = lastSend + MIN_GAP_MS + Math.random() * 3000 - Date.now();
    if (wait > 0) await sleep(wait);
    const result = await job();
    lastSend = Date.now();
    return result;
  });
  queue = p.catch(() => undefined);
  return p;
}

function connectedSocket(): WASocket {
  const sock = connection.socket();
  const { state } = connection.status();
  if (!sock || state !== "connected") throw new Error(`WhatsApp is not connected (state: ${state}).`);
  return sock;
}

// Statuses reach many people at once: they have their own, lower, daily limit.
const statuses = createStatusPublisher({
  db,
  socket: connectedSocket,
  enqueue,
  dailyLimit: Number(process.env.WHATSAPP_STATUS_DAILY_LIMIT ?? 5),
});

// ---------- local HTTP API (127.0.0.1 only, bearer token) ----------
const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".opus": "audio/ogg",
  ".pdf": "application/pdf", ".doc": "application/msword", ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const EXT_OF: Record<string, string> = Object.fromEntries(Object.entries(MIME).map(([e, m]) => [m, e]));

interface SendReq { to: string; text?: string; media_path?: string; as_document?: boolean; voice_note?: boolean; allow_new_contact?: boolean }

async function send(r: SendReq) {
  const s = connectedSocket();
  checkLimits(r.to, !!r.allow_new_contact);
  let content: any;
  if (r.media_path) {
    const buf = await readFile(r.media_path);
    const mimetype = MIME[extname(r.media_path).toLowerCase()] ?? "application/octet-stream";
    const fileName = basename(r.media_path);
    if (r.as_document) content = { document: buf, mimetype, fileName, caption: r.text };
    else if (mimetype === "image/gif") content = { video: buf, gifPlayback: true, caption: r.text };
    else if (mimetype.startsWith("image/")) content = { image: buf, caption: r.text };
    else if (mimetype.startsWith("video/")) content = { video: buf, caption: r.text };
    else if (mimetype.startsWith("audio/")) content = { audio: buf, mimetype, ptt: !!r.voice_note };
    else content = { document: buf, mimetype, fileName, caption: r.text };
  } else {
    if (!r.text) throw new Error("Nothing to send.");
    content = { text: r.text };
  }
  // One message at a time, spaced out, with a human-like "typing..." first.
  return enqueue(async () => {
    try {
      await s.presenceSubscribe(r.to);
      await s.sendPresenceUpdate(r.media_path ? "paused" : "composing", r.to);
      await sleep(Math.min(1200 + (r.text?.length ?? 0) * 40, 6000));
      await s.sendPresenceUpdate("paused", r.to);
    } catch {
      /* presence is cosmetic */
    }
    const sent = await s.sendMessage(r.to, content);
    logSend.run(Math.floor(Date.now() / 1000), r.to);
    if (sent) tx(() => saveMessage(sent, false));
    return { id: sent?.key.id, to: sent?.key.remoteJid ?? r.to };
  });
}

interface StatusReq { text?: string; media_path?: string; background?: string; font?: number }

async function publishStatus(r: StatusReq) {
  let media;
  if (r.media_path) {
    const mimetype = MIME[extname(r.media_path).toLowerCase()];
    const kind = mimetype === "video/mp4" ? "video" : mimetype === "image/jpeg" || mimetype === "image/png" ? "image" : null;
    if (!kind) throw new Error("A status takes a JPG or PNG image, or an MP4 video.");
    media = { kind, mimetype, data: await readFile(r.media_path) } as const;
  }
  return statuses.publish({ text: r.text, media, background: r.background, font: r.font });
}

const getRaw = db.prepare(`SELECT raw, type FROM messages WHERE id = ? AND (? IS NULL OR chat_jid = ?)`);

async function fetchMedia(id: string, chat?: string) {
  const s = connectedSocket();
  const row = getRaw.get(id, chat ?? null, chat ?? null) as any;
  if (!row) throw new Error(`No message with id ${id}.`);
  if (!row.raw) throw new Error("This message has no downloadable media.");
  const msg: WAMessage = JSON.parse(row.raw, BufferJSON.reviver);
  const buf = await downloadMediaMessage(msg, "buffer", {}, { reuploadRequest: s.updateMediaMessage, logger });
  const content: any = normalizeMessageContent(msg.message);
  const type = getContentType(content)!;
  const inner = content[type] ?? content?.documentWithCaptionMessage?.message?.documentMessage;
  const mimetype: string = (inner?.mimetype ?? "application/octet-stream").split(";")[0];
  const name = inner?.fileName ? basename(inner.fileName) : `${id}${EXT_OF[mimetype] ?? ""}`;
  const dir = join(DIR, "media");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}-${name}`.replace(/[^\w.\-]/g, "_"));
  await writeFile(path, buf);
  return { path, mimetype, bytes: buf.length, type: row.type };
}

async function main() {
  // In Docker the gateway and the bridge share BRIDGE_TOKEN; locally a random token goes to bridge.json.
  const token = process.env.BRIDGE_TOKEN || randomBytes(24).toString("hex");
  const host = process.env.BRIDGE_HOST ?? "127.0.0.1";
  await writeFile(BRIDGE_FILE, JSON.stringify({ port: PORT, token, pid: process.pid }), { mode: 0o600 });
  await chmod(BRIDGE_FILE, 0o600);

  createServer(async (req, res) => {
    const reply = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "unauthorized" });
    try {
      if (req.method === "GET" && req.url === "/status") return reply(200, { ...connection.status(), qr: undefined, started_at: STARTED_AT, revision: process.env.DEPLOY_REVISION?.trim() || undefined });
      if (req.method === "GET" && req.url === "/qr") return reply(200, { state: connection.status().state, qr: connection.status().qr ?? null });
      if (req.method === "POST" && req.url === "/pair") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const phone = String(JSON.parse(raw || "{}").phone ?? "").replace(/\D/g, "");
        const sock = connection.socket();
        if (!sock || !phone) return reply(400, { error: "missing phone, or bridge not started" });
        if (connection.status().state === "connected") return reply(409, { error: "already linked" });
        return reply(200, { code: await sock.requestPairingCode(phone) });
      }
      if (req.method === "POST" && (req.url === "/relink" || req.url === "/reconnect")) {
        req.resume();
        if (connection.status().state === "connected") return reply(409, { error: "already linked" });
        await (req.url === "/relink" ? connection.relink() : connection.reconnect());
        return reply(200, { state: connection.status().state });
      }
      if (req.method === "POST" && req.url === "/send") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}") as SendReq;
        if (!body.to) return reply(400, { error: "missing 'to'" });
        return reply(200, await send(body));
      }
      if (req.method === "GET" && req.url === "/statuses") return reply(200, await statuses.overview());
      if (req.method === "POST" && (req.url === "/statuses" || req.url === "/statuses/delete")) {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}");
        if (req.url === "/statuses") return reply(200, await publishStatus(body));
        if (!body.id) return reply(400, { error: "missing 'id'" });
        return reply(200, await statuses.remove(String(body.id)));
      }
      if (req.method === "POST" && req.url === "/media") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const { id, chat } = JSON.parse(raw || "{}");
        if (!id) return reply(400, { error: "missing 'id'" });
        return reply(200, await fetchMedia(id, chat));
      }
      reply(404, { error: "not found" });
    } catch (e: any) {
      reply(500, { error: e?.message ?? String(e) });
    }
  }).listen(PORT, host, () => log(`Bridge API on ${host}:${PORT}`));

  // Clean shutdown so `docker stop` / pm2 never leave auth.db half-written.
  const stop = (sig: string) => {
    log(`${sig} received, closing WhatsApp session...`);
    connection.stop();
    setTimeout(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    }, 1500);
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));

  // Whatever happens on the WhatsApp side, keep answering the admin page.
  process.on("unhandledRejection", (e: any) => {
    log("Unhandled error:", e?.stack ?? e);
    connection.failed(String(e?.message ?? e), false);
  });
  process.on("uncaughtException", (e: any) => {
    log("Unexpected error:", e?.stack ?? e);
    // The API port is taken: nothing can work, let the supervisor restart us.
    if (e?.syscall === "listen") process.exit(1);
    connection.failed(String(e?.message ?? e), true);
  });

  await connection.start();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
