import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { openDb } from "./db.js";
import { BRIDGE_FILE } from "./paths.js";
import { isChannelJid } from "./newsletters.js";

export interface WhatsAppToolOptions {
  /** Bridge base URL and shared token (remote mode). Defaults to bridge.json written by a local bridge. */
  bridgeUrl?: string;
  bridgeToken?: string;
  /** Download an https URL to a local temp file and return its path. Enables `media_url`. */
  resolveMediaUrl?: (url: string) => Promise<string>;
  cleanupMedia?: (path: string) => Promise<void>;
  /** Turn a stored media path into a temporary download link (remote mode). */
  fileLink?: (path: string) => string;
  /** Shared database handle (remote mode). Defaults to a fresh openDb(). */
  db?: ReturnType<typeof openDb>;
  /** Accept media_path on this machine (true locally). Set false on a server so a caller can't send server files. */
  allowLocalPaths?: boolean;
}

const START_HINT =
  process.env.WHATSAPP_START_HINT ?? "Start it with `npm run bridge` in the whatsapp-mcp folder (or `pm2 start whatsapp-bridge`).";

/** Registers the whatsapp_* tools on an MCP server (local stdio or remote HTTP). */
export function registerWhatsAppTools(server: McpServer, options: WhatsAppToolOptions = {}) {
  const db = options.db ?? openDb();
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
    const chatName = row?.chat_name && row.chat_name !== jid ? row.chat_name : null;
    return chatName || row?.name || row?.notify || phoneOf(pn) || jid;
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
    let cfg: { url: string; token: string };
    if (options.bridgeUrl && options.bridgeToken) cfg = { url: options.bridgeUrl, token: options.bridgeToken };
    else {
      try {
        const f = JSON.parse(await readFile(BRIDGE_FILE, "utf8"));
        cfg = { url: `http://127.0.0.1:${f.port}`, token: f.token };
      } catch {
        throw new Error(`The WhatsApp bridge has never run. ${START_HINT}`);
      }
    }
    let res: Response;
    try {
      res = await fetch(`${cfg.url}${path}`, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error(`The WhatsApp bridge is not running. ${START_HINT}`);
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
          st = `${s.state}${s.me ? ` as ${s.me}` : ""} since ${s.since}${s.last_error && s.state !== "connected" ? ` (last error: ${s.last_error})` : ""}`;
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
      description:
        "List recent chats (most recent first), with unread counts and the last message. " +
        "Groups are marked (groupe), WhatsApp channels (@newsletter, read-only broadcasts) are marked (chaîne).",
      inputSchema: {
        query: z.string().optional().describe("Filter by name or number"),
        unread_only: z.boolean().default(false),
        groups: z.enum(["all", "only", "exclude"]).default("all"),
        channels: z.enum(["all", "only", "exclude"]).default("all").describe("WhatsApp channels (@newsletter)"),
        limit: z.number().int().min(1).max(200).default(30),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, unread_only, groups, channels, limit }) =>
      run(() => {
        const where: string[] = ["ch.last_ts IS NOT NULL"];
        const params: any[] = [];
        if (unread_only) where.push("ch.unread > 0");
        if (groups === "only") where.push("ch.is_group = 1");
        if (groups === "exclude") where.push("ch.is_group = 0");
        if (channels === "only") where.push("ch.jid LIKE '%@newsletter'");
        if (channels === "exclude") where.push("ch.jid NOT LIKE '%@newsletter'");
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
        // Unread summary over the same filters (so channels="exclude" leaves channels out of it).
        const totals = db
          .prepare(`SELECT count(*) AS chats, coalesce(sum(ch.unread), 0) AS unread FROM chats ch WHERE ${where.join(" AND ")} AND ch.unread > 0`)
          .get(...params) as any;
        const summary = totals.unread ? `Non lus : ${totals.unread} message(s) dans ${totals.chats} discussion(s).\n` : "";
        return ok(
          summary +
          rows
            .map((r) => {
              const last = r.last_text ? ` | ${r.last_from_me ? "Moi: " : ""}${String(r.last_text).slice(0, 80)}` : "";
              return `${nameOf(r.jid)}${r.is_group ? " (groupe)" : isChannelJid(r.jid) ? " (chaîne)" : ""}${r.unread ? ` [${r.unread} non lus]` : ""} - ${r.last_ts ? fmtTime(r.last_ts) : ""}${last}\n  jid: ${r.jid}`;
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
        ...(options.allowLocalPaths === false
          ? {}
          : { media_path: z.string().optional().describe("Absolute path to a local file to send") }),
        ...(options.resolveMediaUrl
          ? { media_url: z.string().url().optional().describe("HTTPS link of a file to send, instead of media_path") }
          : {}),
        as_document: z.boolean().default(false).describe("Send an image/video as a file attachment (original quality) instead of inline"),
        voice_note: z.boolean().default(false).describe("Send an audio file as a voice note"),
        allow_new_contact: z.boolean().default(false).describe("Allow writing to someone with no previous messages. Only with the user's explicit OK."),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const { to, text, as_document, voice_note, allow_new_contact } = args;
        const mediaUrl = (args as any).media_url as string | undefined;
        let media_path = (args as any).media_path as string | undefined;
        if (media_path && options.allowLocalPaths === false) return err("Local file paths are not accepted on this server; use media_url.");
        if (!text && !media_path && !mediaUrl) return err("Give text, a file, or both.");
        const c = resolveChat(to);
        if (isChannelJid(c.jid))
          return err(
            `${nameOf(c.jid)} est une chaîne WhatsApp (${c.jid}) : on ne peut pas y envoyer de message, seuls ses administrateurs y publient. ` +
              "Choisis une personne ou un groupe."
          );
        let downloaded: string | undefined;
        try {
          if (mediaUrl) media_path = downloaded = await options.resolveMediaUrl!(mediaUrl);
          const r = await bridge("/send", { to: c.jid, text, media_path, as_document, voice_note, allow_new_contact });
          return ok(`Sent to ${nameOf(c.jid)} (${r.to}). Message id ${r.id}.`);
        } finally {
          if (downloaded) await options.cleanupMedia?.(downloaded);
        }
      })
  );

  // ---------- statuses (24 h stories) ----------
  const audienceText = (r: { mode: string; listed: number; count: number }) => {
    const rule =
      r.mode === "whitelist" ? "Partager seulement avec..." : r.mode === "blacklist" ? `Mes contacts sauf... (${r.listed} exclu(s))` : "Mes contacts";
    return `${r.count} personne(s), réglage du téléphone : ${rule}`;
  };

  server.registerTool(
    "whatsapp_status_audience",
    {
      title: "Who can see WhatsApp statuses",
      description:
        "Who would receive a WhatsApp status (24 h story) published now, according to the privacy setting on the user's phone, " +
        "and the statuses published through Claude in the last 24 hours with their ids. Call it before whatsapp_publish_status.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const r = await bridge("/statuses");
        const list = r.active.length
          ? r.active.map((s: any) => `- ${fmtTime(s.ts)} [${s.type}] ${s.text ?? ""} (id: ${s.id})`).join("\n")
          : "aucun";
        const who = r.error ? `Audience inconnue, publication impossible : ${r.error}` : `Visible par ${audienceText(r)}.`;
        const pending = r.publishing ? "\nUn statut est en cours d'envoi." : "";
        return ok(`${who}${pending}\nStatuts publiés par Claude depuis 24 h : ${list.startsWith("-") ? "\n" + list : list}`);
      })
  );

  server.registerTool(
    "whatsapp_publish_status",
    {
      title: "Publish a WhatsApp status",
      description:
        "Publish a status (story visible for 24 h) on the user's own WhatsApp: a text on a coloured background, or an image/video with `text` as caption. " +
        "Always show the exact content and the audience (whatsapp_status_audience) and get an explicit OK first. " +
        "The audience is always the status privacy setting of the user's phone, read again at publishing time; it can't be changed from here. " +
        "Nothing is published if that setting can't be read. Can take a minute or more with many contacts: if the call times out, " +
        "check whatsapp_status_audience before trying again, to avoid publishing twice.",
      inputSchema: {
        text: z.string().max(700).optional().describe("Text of the status, or caption of the media"),
        ...(options.allowLocalPaths === false
          ? {}
          : { media_path: z.string().optional().describe("Absolute path to a local JPG, PNG or MP4 file") }),
        ...(options.resolveMediaUrl ? { media_url: z.string().url().optional().describe("HTTPS link of a JPG, PNG or MP4 file") } : {}),
        background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Background colour of a text status, e.g. #2F5BFF"),
        font: z.number().int().min(0).max(5).optional().describe("Font of a text status (0 to 5)"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const { text, background, font } = args;
        const mediaUrl = (args as any).media_url as string | undefined;
        let media_path = (args as any).media_path as string | undefined;
        if (media_path && options.allowLocalPaths === false) return err("Local file paths are not accepted on this server; use media_url.");
        if (!text?.trim() && !media_path && !mediaUrl) return err("Give text, a file, or both.");
        let downloaded: string | undefined;
        try {
          if (mediaUrl) media_path = downloaded = await options.resolveMediaUrl!(mediaUrl);
          const r = await bridge("/statuses", { text, media_path, background, font });
          return ok(`Statut envoyé à ${audienceText(r)}. Id : ${r.id}.`);
        } finally {
          if (downloaded) await options.cleanupMedia?.(downloaded);
        }
      })
  );

  server.registerTool(
    "whatsapp_delete_status",
    {
      title: "Delete a WhatsApp status",
      description: "Delete, for everyone, a status published with whatsapp_publish_status. Ids are listed by whatsapp_status_audience. Get the user's OK first.",
      inputSchema: { status_id: z.string() },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ status_id }) =>
      run(async () => {
        await bridge("/statuses/delete", { id: status_id });
        return ok(`Suppression du statut ${status_id} envoyée.`);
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
        const where = options.fileLink ? `Download link (valid 15 min): ${options.fileLink(r.path)}` : `Saved to ${r.path}`;
        const info = `${where} (${r.mimetype}, ${Math.round(r.bytes / 1024)} KB).`;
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
}
