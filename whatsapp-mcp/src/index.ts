#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openDb } from "./db.js";
import { BRIDGE_FILE } from "./paths.js";

const db = openDb();
const server = new McpServer({ name: "whatsapp", version: "0.2.0" });

const ok = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const err = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });
async function run(fn: () => Promise<ReturnType<typeof ok>> | ReturnType<typeof ok>) {
  try {
    return await fn();
  } catch (e: any) {
    return err(e?.message ?? String(e));
  }
}

// ---------- helpers ----------
const phoneOf = (jid?: string | null) => (jid && jid.endsWith("@s.whatsapp.net") ? "+" + jid.split("@")[0].split(":")[0] : null);

/** Best display name for a jid (chat or sender). */
function nameOf(jid: string): string {
  const row = db
    .prepare(
      `SELECT ch.name AS chat_name, co.name, co.notify, co.pn
       FROM (SELECT ? AS jid) j
       LEFT JOIN chats ch ON ch.jid = j.jid
       LEFT JOIN contacts co ON co.jid = j.jid OR co.lid = j.jid OR co.pn = j.jid
       ORDER BY co.name IS NULL, co.notify IS NULL LIMIT 1`
    )
    .get(jid) as any;
  const pn = row?.pn ?? (jid.endsWith("@s.whatsapp.net") ? jid : null);
  return row?.chat_name || row?.name || row?.notify || phoneOf(pn) || jid;
}

const fmtTime = (ts: number) =>
  new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

interface ChatRow { jid: string; name: string | null; is_group: number; last_ts: number | null; unread: number }

/** Resolve a chat from a jid, a phone number or a (partial) name. */
function resolveChat(query: string): ChatRow {
  const q = query.trim();
  if (q.includes("@")) {
    return (db.prepare(`SELECT * FROM chats WHERE jid = ?`).get(q) as ChatRow | undefined) ?? {
      jid: q, name: null, is_group: q.endsWith("@g.us") ? 1 : 0, last_ts: null, unread: 0,
    };
  }
  const digits = q.replace(/[\s+().-]/g, "");
  if (/^\d{8,15}$/.test(digits)) {
    const pn = `${digits}@s.whatsapp.net`;
    const lid = (db.prepare(`SELECT lid FROM contacts WHERE pn = ? AND lid IS NOT NULL`).get(pn) as any)?.lid;
    const row = db.prepare(`SELECT * FROM chats WHERE jid IN (?, ?) ORDER BY last_ts DESC LIMIT 1`).get(pn, lid ?? pn) as ChatRow | undefined;
    return row ?? { jid: pn, name: null, is_group: 0, last_ts: null, unread: 0 };
  }
  const like = `%${q.toLowerCase()}%`;
  const rows = db
    .prepare(
      `SELECT DISTINCT ch.* FROM chats ch
       LEFT JOIN contacts co ON co.jid = ch.jid OR co.lid = ch.jid OR co.pn = ch.jid
       WHERE lower(ch.name) LIKE ? OR lower(co.name) LIKE ? OR lower(co.notify) LIKE ?
       ORDER BY ch.last_ts DESC LIMIT 6`
    )
    .all(like, like, like) as unknown as ChatRow[];
  if (!rows.length) throw new Error(`No chat matches "${query}". Try a phone number with country code, or whatsapp_list_chats.`);
  const exact = rows.filter((r) => nameOf(r.jid).toLowerCase() === q.toLowerCase());
  if (exact.length === 1) return exact[0];
  if (rows.length > 1)
    throw new Error(
      `Several chats match "${query}":\n` + rows.map((r) => `- ${nameOf(r.jid)} (${r.jid})`).join("\n") + "\nAsk the user which one, then pass the jid."
    );
  return rows[0];
}

function fmtMessages(rows: any[], withChat = false): string {
  return rows
    .map((m) => {
      const who = m.from_me ? "Moi" : m.sender_name || nameOf(m.sender_jid);
      const where = withChat ? ` [${nameOf(m.chat_jid)}]` : "";
      const media = m.raw_present ? ` (media id: ${m.id}, open with whatsapp_get_media)` : "";
      return `${fmtTime(m.ts)}${where} ${who}: ${m.text ?? ""}${media}`;
    })
    .join("\n");
}

async function bridge(path: string, body?: unknown) {
  let cfg: { port: number; token: string };
  try {
    cfg = JSON.parse(await readFile(BRIDGE_FILE, "utf8"));
  } catch {
    throw new Error("The WhatsApp bridge has never run. Start it with `npm run bridge` in the whatsapp-mcp folder.");
  }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("The WhatsApp bridge is not running. Start it with `npm run bridge` (or `pm2 start whatsapp-bridge`).");
  }
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(data?.error ?? `Bridge error ${res.status}`);
  return data;
}

// ---------- tools ----------
server.registerTool(
  "whatsapp_status",
  { title: "WhatsApp status", description: "Is the WhatsApp bridge connected, and how much is stored locally.", annotations: { readOnlyHint: true } },
  async () =>
    run(async () => {
      const counts = db.prepare(`SELECT (SELECT count(*) FROM chats) AS chats, (SELECT count(*) FROM messages) AS messages, (SELECT max(ts) FROM messages) AS last`).get() as any;
      let st = "bridge not running";
      try {
        const s = await bridge("/status");
        st = `${s.state}${s.me ? ` as ${s.me}` : ""} since ${s.since}`;
      } catch (e: any) {
        st = e.message;
      }
      return ok(`Bridge: ${st}\nStored: ${counts.chats} chats, ${counts.messages} messages, latest ${counts.last ? fmtTime(counts.last) : "none"}.`);
    })
);

server.registerTool(
  "whatsapp_list_chats",
  {
    title: "List WhatsApp chats",
    description: "List recent chats (most recent first), with unread counts and the last message.",
    inputSchema: {
      query: z.string().optional().describe("Filter by name or number"),
      unread_only: z.boolean().default(false),
      groups: z.enum(["all", "only", "exclude"]).default("all"),
      limit: z.number().int().min(1).max(200).default(30),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, unread_only, groups, limit }) =>
    run(() => {
      const where: string[] = ["ch.last_ts IS NOT NULL"];
      const params: any[] = [];
      if (unread_only) where.push("ch.unread > 0");
      if (groups === "only") where.push("ch.is_group = 1");
      if (groups === "exclude") where.push("ch.is_group = 0");
      if (query) {
        where.push(`(lower(ch.name) LIKE ? OR ch.jid LIKE ? OR EXISTS (SELECT 1 FROM contacts co WHERE (co.jid = ch.jid OR co.lid = ch.jid) AND (lower(co.name) LIKE ? OR lower(co.notify) LIKE ? OR co.pn LIKE ?)))`);
        const l = `%${query.toLowerCase().replace(/^\+/, "")}%`;
        params.push(l, l, l, l, l);
      }
      const rows = db
        .prepare(
          `SELECT ch.*, (SELECT text FROM messages m WHERE m.chat_jid = ch.jid ORDER BY ts DESC LIMIT 1) AS last_text,
                  (SELECT from_me FROM messages m WHERE m.chat_jid = ch.jid ORDER BY ts DESC LIMIT 1) AS last_from_me
           FROM chats ch WHERE ${where.join(" AND ")} ORDER BY ch.last_ts DESC LIMIT ?`
        )
        .all(...params, limit) as any[];
      if (!rows.length) return ok("No chats found.");
      return ok(
        rows
          .map((r) => {
            const last = r.last_text ? ` | ${r.last_from_me ? "Moi: " : ""}${String(r.last_text).slice(0, 80)}` : "";
            return `${nameOf(r.jid)}${r.is_group ? " (groupe)" : ""}${r.unread ? ` [${r.unread} non lus]` : ""} - ${r.last_ts ? fmtTime(r.last_ts) : ""}${last}\n  jid: ${r.jid}`;
          })
          .join("\n")
      );
    })
);

server.registerTool(
  "whatsapp_get_messages",
  {
    title: "Read a WhatsApp conversation",
    description: "Read the messages of one chat, oldest to newest. `chat` can be a name, a phone number with country code, or a jid.",
    inputSchema: {
      chat: z.string(),
      limit: z.number().int().min(1).max(500).default(50),
      since: z.string().optional().describe("ISO date/time: only messages after this"),
      before: z.string().optional().describe("ISO date/time: only messages before this (for paging back)"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ chat, limit, since, before }) =>
    run(() => {
      const c = resolveChat(chat);
      const params: any[] = [c.jid];
      let extra = "";
      if (since) (extra += " AND ts >= ?"), params.push(Math.floor(Date.parse(since) / 1000));
      if (before) (extra += " AND ts < ?"), params.push(Math.floor(Date.parse(before) / 1000));
      const rows = db
        .prepare(`SELECT * FROM (SELECT *, raw IS NOT NULL AS raw_present FROM messages WHERE chat_jid = ?${extra} ORDER BY ts DESC LIMIT ?) ORDER BY ts`)
        .all(...params, limit) as any[];
      const header = `Chat: ${nameOf(c.jid)} (${c.jid})${c.unread ? `, ${c.unread} unread` : ""}\n`;
      return ok(header + (rows.length ? fmtMessages(rows) : "No stored messages for this chat yet."));
    })
);

server.registerTool(
  "whatsapp_search_messages",
  {
    title: "Search WhatsApp messages",
    description: "Full-text search (case-insensitive) across stored messages, newest first.",
    inputSchema: {
      query: z.string().min(2),
      chat: z.string().optional().describe("Restrict to one chat (name, number or jid)"),
      since: z.string().optional().describe("ISO date/time"),
      limit: z.number().int().min(1).max(200).default(30),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, chat, since, limit }) =>
    run(() => {
      const params: any[] = [`%${query.toLowerCase()}%`];
      let extra = "";
      if (chat) (extra += " AND chat_jid = ?"), params.push(resolveChat(chat).jid);
      if (since) (extra += " AND ts >= ?"), params.push(Math.floor(Date.parse(since) / 1000));
      const rows = db.prepare(`SELECT *, raw IS NOT NULL AS raw_present FROM messages WHERE lower(text) LIKE ?${extra} ORDER BY ts DESC LIMIT ?`).all(...params, limit) as any[];
      return ok(rows.length ? fmtMessages(rows, true) : `No message contains "${query}".`);
    })
);

server.registerTool(
  "whatsapp_send_message",
  {
    title: "Send a WhatsApp message",
    description:
      "Send a message from the user's own WhatsApp. Messages go out under their name and can't be unsent: " +
      "always show the exact recipient and text and get an explicit OK first. Never send bulk or unsolicited messages " +
      "(it gets the number banned). `to` can be a name, a phone number with country code, or a jid. " +
      "Optionally attach a local file: images and videos display inline in the chat, other files arrive as attachments; " +
      "`text` becomes the caption. Safety: messages are spaced out with a typing indicator, capped per day, and refused " +
      "to numbers the user never talked to unless allow_new_contact is true (only set it if the user explicitly confirms).",
    inputSchema: {
      to: z.string(),
      text: z.string().optional(),
      media_path: z.string().optional().describe("Absolute path to a local file to send"),
      as_document: z.boolean().default(false).describe("Send an image/video as a file attachment (original quality) instead of inline"),
      voice_note: z.boolean().default(false).describe("Send an audio file as a voice note"),
      allow_new_contact: z.boolean().default(false).describe("Allow writing to someone with no previous messages. Only with the user's explicit OK."),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  async ({ to, text, media_path, as_document, voice_note, allow_new_contact }) =>
    run(async () => {
      if (!text && !media_path) return err("Give text, media_path or both.");
      const c = resolveChat(to);
      const r = await bridge("/send", { to: c.jid, text, media_path, as_document, voice_note, allow_new_contact });
      return ok(`Sent to ${nameOf(c.jid)} (${r.to}). Message id ${r.id}.`);
    })
);

server.registerTool(
  "whatsapp_get_media",
  {
    title: "Open a received WhatsApp photo, video, voice note or document",
    description:
      "Download the media of a message (use the media id shown by whatsapp_get_messages / whatsapp_search_messages). " +
      "Images are returned so you can see them; other files are saved locally and their path is returned.",
    inputSchema: { message_id: z.string(), chat: z.string().optional().describe("Chat of the message, if known") },
    annotations: { readOnlyHint: true },
  },
  async ({ message_id, chat }) => {
    try {
      const jid = chat ? resolveChat(chat).jid : undefined;
      const r = await bridge("/media", { id: message_id, chat: jid });
      const info = `Saved to ${r.path} (${r.mimetype}, ${Math.round(r.bytes / 1024)} KB).`;
      if (r.mimetype.startsWith("image/") && r.bytes < 5 * 1024 * 1024) {
        const data = (await readFile(r.path)).toString("base64");
        return { content: [{ type: "image" as const, data, mimeType: r.mimetype }, { type: "text" as const, text: info }] };
      }
      return ok(info);
    } catch (e: any) {
      return err(e?.message ?? String(e));
    }
  }
);

await server.connect(new StdioServerTransport());
