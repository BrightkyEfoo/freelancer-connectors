import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_POST_LENGTH, RECONNECT_HINT, checkMedia, deletePost, publishPost } from "./linkedin.js";
import { MAX_COMMENT_LENGTH, createComment, deleteComment, parseTarget } from "./comments.js";
import { registerLinkedInReaderTools } from "./reader-tools.js";
import { loadDrafts, saveDrafts, loadToken, type Draft } from "./store.js";

export interface LinkedInToolOptions {
  /** Download an https URL to a local temp file and return its path. Enables `media_urls`. */
  resolveMediaUrl?: (url: string) => Promise<string>;
  /** Called with each downloaded path once the post is done. */
  cleanupMedia?: (path: string) => Promise<void>;
  /** Accept media_paths on this machine (true locally). Set false on a server so a caller can't attach server files. */
  allowLocalPaths?: boolean;
}

async function expiryWarning(): Promise<string> {
  const t = await loadToken();
  if (!t) return "";
  const days = Math.floor((t.expires_at - Date.now()) / 86400000);
  return days < 7 ? `\n⚠️ The LinkedIn token expires in ${days} days. ${RECONNECT_HINT}.` : "";
}

/** Registers the linkedin_* tools on an MCP server (local stdio or remote HTTP). */
export function registerLinkedInTools(server: McpServer, opts: LinkedInToolOptions = {}) {
  registerLinkedInReaderTools(server);
  const allowLocal = opts.allowLocalPaths ?? true;
  const NO_LOCAL = "Local file paths are not accepted on this server; use media_urls (https links) instead.";
  const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
  const error = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

  async function run<T>(fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (err: any) {
      return error(err?.message ?? String(err));
    }
  }

  const visibility = z
    .enum(["PUBLIC", "CONNECTIONS"])
    .default("PUBLIC")
    .describe("PUBLIC = anyone, CONNECTIONS = your network only");
  const postFields = {
    text: z.string().min(1).max(MAX_POST_LENGTH).describe("Post text, plain text, line breaks allowed"),
    visibility,
    media_paths: z
      .array(z.string())
      .max(20)
      .optional()
      .describe(
        "Absolute local paths of files to attach: 1-20 images (JPG/PNG/GIF), OR 1 video (MP4/MOV, max 500 MB), " +
          "OR 1 document shown as a swipeable carousel (PDF/PPTX/DOCX, max 100 MB). Don't mix kinds."
      ),
    media_title: z.string().optional().describe("Title for a video or document; required for a document"),
    alt_texts: z.array(z.string()).optional().describe("Alt text per image, same order as media_paths"),
    article_url: z.string().url().optional().describe("Link to share as an article card (not with media)"),
  };
  const { media_paths: _localPaths, ...remoteFields } = postFields;
  const draftFields = allowLocal ? postFields : remoteFields;
  const mediaUrls = z
    .array(z.string().url())
    .max(20)
    .optional()
    .describe("HTTPS links of files to attach, instead of media_paths (same rules: 1-20 images, or 1 video, or 1 document)");

  server.registerTool(
    "linkedin_whoami",
    {
      title: "LinkedIn account status",
      description: "Show which LinkedIn account is connected and when the token expires.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const t = await loadToken();
        if (!t) return text(`Not connected. ${RECONNECT_HINT}.`);
        const days = Math.floor((t.expires_at - Date.now()) / 86400000);
        return text(
          `Connected as ${t.name ?? t.person_urn} (${t.person_urn}). ` +
            (days >= 0 ? `Token expires in ${days} days.` : `Token EXPIRED. ${RECONNECT_HINT}.`) +
            ` Scopes: ${t.scope}`
        );
      })
  );

  server.registerTool(
    "linkedin_publish_post",
    {
      title: "Publish a LinkedIn post",
      description:
        "Publish a post on the user's personal LinkedIn profile. This is public and immediate: " +
        "always show the user the final text and get their explicit OK before calling. " +
        "Pass draft_id to publish a saved draft, or text to publish directly.",
      inputSchema: {
        draft_id: z.string().optional().describe("ID of a saved draft to publish (other fields ignored)"),
        text: postFields.text.optional(),
        visibility: postFields.visibility,
        ...(allowLocal ? { media_paths: postFields.media_paths } : {}),
        media_title: postFields.media_title,
        alt_texts: postFields.alt_texts,
        article_url: postFields.article_url,
        ...(opts.resolveMediaUrl ? { media_urls: mediaUrls } : {}),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        let input = args as Omit<Draft, "id" | "created_at" | "updated_at">;
        let drafts: Draft[] | null = null;
        if (args.draft_id) {
          drafts = await loadDrafts();
          const d = drafts.find((x) => x.id === args.draft_id);
          if (!d) return error(`No draft with id ${args.draft_id}.`);
          input = d.image_path && !d.media_paths
            ? { ...d, media_paths: [d.image_path], alt_texts: d.image_alt ? [d.image_alt] : undefined }
            : d;
        } else if (!args.text) {
          return error("Give either text or draft_id.");
        }
        if (!allowLocal && input.media_paths?.length) return error(NO_LOCAL);
        const urls = (input as any).media_urls as string[] | undefined;
        const downloaded: string[] = [];
        try {
          if (urls?.length) {
            if (!opts.resolveMediaUrl) return error("media_urls is not supported here; use media_paths.");
            for (const u of urls) downloaded.push(await opts.resolveMediaUrl(u));
          }
          const media_paths = [...(input.media_paths ?? []), ...downloaded];
          const res = await publishPost({ ...input, media_paths, visibility: input.visibility ?? "PUBLIC" });
          if (drafts && args.draft_id) await saveDrafts(drafts.filter((x) => x.id !== args.draft_id));
          return text(`Published. ${res.url || res.urn}\nPost URN: ${res.urn}${await expiryWarning()}`);
        } finally {
          await Promise.all(downloaded.map((p) => opts.cleanupMedia?.(p)));
        }
      })
  );

  server.registerTool(
    "linkedin_delete_post",
    {
      title: "Delete a LinkedIn post",
      description: "Delete one of the user's posts by its URN (as returned by linkedin_publish_post). Ask first.",
      inputSchema: { urn: z.string().describe("e.g. urn:li:share:123 or urn:li:ugcPost:123") },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ urn }) =>
      run(async () => {
        await deletePost(urn);
        return text(`Deleted ${urn}.`);
      })
  );

  server.registerTool(
    "linkedin_comment",
    {
      title: "Comment on a LinkedIn post",
      description:
        "Comment on a LinkedIn post (the user's or someone else's) as the user, or reply to a comment. " +
        "This is public and immediate: always show the user the final text and which post it goes to, and get their " +
        "explicit OK before calling, for each comment. Never comment in bulk. " +
        "Read the post first (linkedin_get_post), or ask the user to paste it if reading isn't set up.",
      inputSchema: {
        target: z
          .string()
          .describe("Link copied from LinkedIn, or URN. A post link comments on the post; a comment link replies to that comment"),
        text: z.string().min(1).max(MAX_COMMENT_LENGTH).describe("Comment text, plain text, line breaks allowed"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const where = parseTarget(args.target);
        const res = await createComment(where, args.text);
        return text(
          `${where.comment ? "Reply" : "Comment"} posted. ${res.url}\n` +
            (res.urn ? `Comment URN: ${res.urn}` : "LinkedIn returned no comment id; don't post it again.") +
            (await expiryWarning())
        );
      })
  );

  server.registerTool(
    "linkedin_delete_comment",
    {
      title: "Delete a LinkedIn comment",
      description: "Delete one of the user's own comments, by its URN (as returned by linkedin_comment) or its link. Ask first.",
      inputSchema: { comment: z.string().describe("e.g. urn:li:comment:(urn:li:activity:123,456)") },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ comment }) =>
      run(async () => {
        const where = parseTarget(comment);
        await deleteComment(where);
        return text(`Deleted ${where.comment}.`);
      })
  );

  server.registerTool(
    "linkedin_save_draft",
    {
      title: "Save a LinkedIn draft",
      description: "Save (or update, with id) a post draft locally. Nothing is sent to LinkedIn.",
      inputSchema: {
        id: z.string().optional().describe("Existing draft id to update"),
        ...draftFields,
        ...(opts.resolveMediaUrl ? { media_urls: mediaUrls } : {}),
      },
    },
    async (args) =>
      run(async () => {
        const a = args as typeof args & { media_paths?: string[] };
        if (!allowLocal && a.media_paths?.length) return error(NO_LOCAL);
        checkMedia(a.media_paths, args.article_url);
        const drafts = await loadDrafts();
        const now = new Date().toISOString();
        const existing = args.id ? drafts.find((d) => d.id === args.id) : undefined;
        if (args.id && !existing) return error(`No draft with id ${args.id}.`);
        const draft: Draft = {
          id: existing?.id ?? randomUUID().slice(0, 8),
          text: args.text,
          visibility: args.visibility,
          media_paths: a.media_paths,
          media_title: args.media_title,
          alt_texts: args.alt_texts,
          article_url: args.article_url,
          media_urls: (args as any).media_urls,
          created_at: existing?.created_at ?? now,
          updated_at: now,
        };
        await saveDrafts(existing ? drafts.map((d) => (d.id === draft.id ? draft : d)) : [...drafts, draft]);
        return text(`Draft ${draft.id} saved (${draft.text.length}/${MAX_POST_LENGTH} characters).`);
      })
  );

  server.registerTool(
    "linkedin_list_drafts",
    {
      title: "List LinkedIn drafts",
      description: "List locally saved post drafts with their full text.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const drafts = await loadDrafts();
        if (!drafts.length) return text("No drafts.");
        return text(
          drafts
            .map(
              (d) =>
                `[${d.id}] ${d.visibility}, updated ${d.updated_at}` +
                (d.media_paths?.length ? `, media: ${d.media_paths.join(", ")}` : "") +
                (d.media_urls?.length ? `, media links: ${d.media_urls.join(", ")}` : "") +
                (d.article_url ? `, link: ${d.article_url}` : "") +
                `\n${d.text}`
            )
            .join("\n\n---\n\n")
        );
      })
  );

  server.registerTool(
    "linkedin_delete_draft",
    {
      title: "Delete a LinkedIn draft",
      description: "Delete a locally saved draft.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) =>
      run(async () => {
        const drafts = await loadDrafts();
        if (!drafts.some((d) => d.id === id)) return error(`No draft with id ${id}.`);
        await saveDrafts(drafts.filter((d) => d.id !== id));
        return text(`Draft ${id} deleted.`);
      })
  );
}
