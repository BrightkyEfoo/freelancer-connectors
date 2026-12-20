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
import { readFile, writeFile, chmod } from "node:fs/promises";
import { basename, extname } from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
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
import { AUTH_DB_PATH, BRIDGE_FILE } from "./paths.js";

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
  INSERT INTO messages (chat_jid, id, sender_jid, sender_name, from_me, ts, type, text)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(chat_jid, id) DO UPDATE SET text = COALESCE(excluded.text, messages.text)`);
const bumpUnread = db.prepare(`UPDATE chats SET unread = unread + 1 WHERE jid = ?`);

const num = (v: unknown): number => (v == null ? 0 : typeof v === "number" ? v : Number(v as any));

function saveChat(c: Partial<Chat>) {
  if (!c.id || c.id === "status@broadcast") return;
  const ts = num(c.conversationTimestamp ?? c.lastMessageRecvTimestamp) || null;
  const unread = c.unreadCount == null ? null : Math.max(0, num(c.unreadCount));
  upsertChat.run(c.id, c.name ?? null, isJidGroup(c.id) ? 1 : 0, ts, unread ?? 0, unread);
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
  insertMessage.run(chat, m.key.id, sender, fromMe ? null : (m.pushName ?? null), fromMe, ts, t.type, t.text);
  upsertChat.run(chat, null, isJidGroup(chat) ? 1 : 0, ts, 0, null);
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
let sock: WASocket | null = null;
let status: { state: string; me?: string; qr?: string; since: string } = { state: "starting", since: new Date().toISOString() };
const setStatus = (state: string, extra: object = {}) => (status = { state, since: new Date().toISOString(), ...extra });

async function start() {
  const { state, saveCreds } = await useSqliteAuthState({ dbPath: AUTH_DB_PATH, driver: "node:sqlite" });
  sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    browser: Browsers.macOS("Desktop"),
    syncFullHistory: true,
    markOnlineOnConnect: false, // don't change your "online" status or notifications on the phone
  });
  const s = sock;

  s.ev.on("creds.update", saveCreds);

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

  s.ev.on("connection.update", async (u) => {
    if (u.qr && !PAIR_NUMBER) {
      setStatus("waiting_for_qr", { qr: u.qr });
      log("Scan this QR code: WhatsApp > Settings > Linked devices > Link a device");
      qrcode.generate(u.qr, { small: true });
    }
    if (u.connection === "open") {
      setStatus("connected", { me: s.user?.id });
      log(`Connected as ${s.user?.name ?? ""} (${s.user?.id})`);
      try {
        const groups = await s.groupFetchAllParticipating();
        tx(() => Object.values(groups).forEach((g) => upsertChat.run(g.id, g.subject, 1, null, 0, null)));
      } catch (e: any) {
        log("Could not fetch groups:", e?.message ?? e);
      }
    }
    if (u.connection === "close") {
      const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        setStatus("logged_out");
        log("Logged out from the phone. Delete", AUTH_DB_PATH, "and run the bridge again to relink.");
        process.exit(1);
      }
      if (code === DisconnectReason.connectionReplaced) {
        setStatus("replaced");
        log("Another bridge instance took over this session. Stopping this one.");
        process.exit(1);
      }
      setStatus("reconnecting");
      log(`Connection closed (${code ?? "unknown"}), reconnecting...`);
      setTimeout(() => start().catch((e) => log("Restart failed:", e)), code === DisconnectReason.restartRequired ? 0 : 3000);
    }
  });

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

// ---------- local HTTP API (127.0.0.1 only, bearer token) ----------
const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
};

async function send(to: string, text?: string, mediaPath?: string) {
  if (!sock || status.state !== "connected") throw new Error(`WhatsApp is not connected (state: ${status.state}).`);
  let content: any;
  if (mediaPath) {
    const buf = await readFile(mediaPath);
    const ext = extname(mediaPath).toLowerCase();
    const mimetype = MIME[ext] ?? "application/octet-stream";
    if (mimetype.startsWith("image/")) content = { image: buf, caption: text };
    else if (mimetype.startsWith("video/")) content = { video: buf, caption: text };
    else if (mimetype.startsWith("audio/")) content = { audio: buf, mimetype };
    else content = { document: buf, mimetype, fileName: basename(mediaPath), caption: text };
  } else {
    if (!text) throw new Error("Nothing to send.");
    content = { text };
  }
  const sent = await sock.sendMessage(to, content);
  if (sent) tx(() => saveMessage(sent, false));
  return { id: sent?.key.id, to: sent?.key.remoteJid ?? to };
}

async function main() {
  const token = randomBytes(24).toString("hex");
  await writeFile(BRIDGE_FILE, JSON.stringify({ port: PORT, token, pid: process.pid }), { mode: 0o600 });
  await chmod(BRIDGE_FILE, 0o600);

  createServer(async (req, res) => {
    const reply = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "unauthorized" });
    try {
      if (req.method === "GET" && req.url === "/status") return reply(200, { ...status, qr: undefined });
      if (req.method === "POST" && req.url === "/send") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const { to, text, media_path } = JSON.parse(raw || "{}");
        if (!to) return reply(400, { error: "missing 'to'" });
        return reply(200, await send(to, text, media_path));
      }
      reply(404, { error: "not found" });
    } catch (e: any) {
      reply(500, { error: e?.message ?? String(e) });
    }
  }).listen(PORT, "127.0.0.1", () => log(`Bridge API on 127.0.0.1:${PORT}`));

  await start();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
