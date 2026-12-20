#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MAX_POST_LENGTH, checkMedia, deletePost, publishPost, requireToken } from "./linkedin.js";
import { loadDrafts, saveDrafts, loadToken, type Draft } from "./store.js";

const server = new McpServer({ name: "linkedin", version: "0.2.0" });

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
      if (!t) return text("Not connected. Run `npm run auth` in the linkedin-mcp folder.");
      const days = Math.floor((t.expires_at - Date.now()) / 86400000);
      return text(
        `Connected as ${t.name ?? t.person_urn} (${t.person_urn}). ` +
          (days >= 0 ? `Token expires in ${days} days.` : "Token EXPIRED, run `npm run auth`.") +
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
      media_paths: postFields.media_paths,
      media_title: postFields.media_title,
      alt_texts: postFields.alt_texts,
      article_url: postFields.article_url,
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
      const res = await publishPost({ ...input, visibility: input.visibility ?? "PUBLIC" });
      if (drafts && args.draft_id) await saveDrafts(drafts.filter((x) => x.id !== args.draft_id));
      return text(`Published. ${res.url || res.urn}\nPost URN: ${res.urn}`);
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
  "linkedin_save_draft",
  {
    title: "Save a LinkedIn draft",
    description: "Save (or update, with id) a post draft locally. Nothing is sent to LinkedIn.",
    inputSchema: { id: z.string().optional().describe("Existing draft id to update"), ...postFields },
  },
  async (args) =>
    run(async () => {
      checkMedia(args.media_paths, args.article_url);
      const drafts = await loadDrafts();
      const now = new Date().toISOString();
      const existing = args.id ? drafts.find((d) => d.id === args.id) : undefined;
      if (args.id && !existing) return error(`No draft with id ${args.id}.`);
      const draft: Draft = {
        id: existing?.id ?? randomUUID().slice(0, 8),
        text: args.text,
        visibility: args.visibility,
        media_paths: args.media_paths,
        media_title: args.media_title,
        alt_texts: args.alt_texts,
        article_url: args.article_url,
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

// Warn early (on stderr, never stdout) if the token is missing or expired.
requireToken().catch((e) => console.error(`[linkedin-mcp] ${e.message}`));

await server.connect(new StdioServerTransport());
