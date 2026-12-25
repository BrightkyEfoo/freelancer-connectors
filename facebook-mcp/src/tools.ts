import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_IMAGES, RECONNECT_HINT, checkPage, deletePost, listPosts, publishPost, requirePage, scheduleTime } from "./facebook.js";
import { loadAccount } from "./store.js";

export interface FacebookToolOptions {
  /** Downloads an https URL to a local temp file and returns its path. */
  resolveMediaUrl: (url: string) => Promise<string>;
  /** Called with each downloaded path once the post is done. */
  cleanupMedia: (path: string) => Promise<void>;
}

/** Registers the facebook_* tools. */
export function registerFacebookTools(server: McpServer, opts: FacebookToolOptions) {
  const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
  async function run(fn: () => Promise<string>) {
    try {
      return text(await fn());
    } catch (err: any) {
      return { ...text(err?.message ?? String(err)), isError: true };
    }
  }
  const page = z.string().optional().describe("Page name or id. Optional when a single Page is connected.");

  server.registerTool(
    "facebook_status",
    {
      title: "Facebook Pages status",
      description: "List the connected Facebook Pages and check that access to each still works. Personal profiles are not supported by Facebook's API.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const account = await loadAccount();
        if (!account?.pages.length) return `No Facebook Page connected. ${RECONNECT_HINT}.`;
        const lines = await Promise.all(
          account.pages.map(async (p) => {
            const c = await checkPage(p);
            return `- ${p.name} (${p.id}): ${c.ok ? "OK" : c.error}`;
          })
        );
        return lines.join("\n");
      })
  );

  server.registerTool(
    "facebook_publish_post",
    {
      title: "Publish on a Facebook Page",
      description:
        "Publish or schedule a post on one of the user's Facebook Pages (not their personal profile). Public and immediate unless scheduled_at is set: " +
        "always show the user the final text, the Page and the time, and get their explicit OK before calling.",
      inputSchema: {
        page,
        text: z.string().max(63206).optional().describe("Post text, plain text, line breaks allowed"),
        link: z.url().optional().describe("Link to share as a card (not with media_urls)"),
        media_urls: z
          .array(z.url())
          .max(MAX_IMAGES)
          .optional()
          .describe(`HTTPS links of files to attach: 1-${MAX_IMAGES} photos (JPG/PNG/GIF, 10 MB each) OR 1 video (MP4/MOV)`),
        alt_texts: z.array(z.string()).optional().describe("Alt text per photo, same order as media_urls"),
        scheduled_at: z.iso
          .datetime({ offset: true })
          .optional()
          .describe("Publish later: ISO date with time zone, e.g. 2027-01-05T09:00:00+01:00. Between 10 minutes and 30 days from now."),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const target = await requirePage(args.page);
        scheduleTime(args.scheduled_at); // refuse a bad date before downloading anything
        const files: string[] = [];
        try {
          for (const u of args.media_urls ?? []) files.push(await opts.resolveMediaUrl(u));
          const res = await publishPost({ ...args, page: target, media_paths: files });
          const what = args.scheduled_at ? `Scheduled for ${args.scheduled_at}` : "Published";
          return `${what} on ${target.name}. ${res.url}\nPost id: ${res.id}`;
        } finally {
          await Promise.all(files.map((f) => opts.cleanupMedia(f)));
        }
      })
  );

  server.registerTool(
    "facebook_list_posts",
    {
      title: "List Facebook Page posts",
      description: "List the latest published posts of a Page, or the scheduled ones.",
      inputSchema: {
        page,
        scheduled: z.boolean().default(false).describe("true = posts waiting to be published"),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const posts = await listPosts(await requirePage(args.page), args.scheduled, args.limit);
        if (!posts.length) return args.scheduled ? "No scheduled posts." : "No posts.";
        return posts
          .map((p) => {
            const when = p.scheduled_publish_time ? `scheduled for ${new Date(p.scheduled_publish_time * 1000).toISOString()}` : p.created_time;
            return `[${p.id}] ${when} ${p.permalink_url ?? ""}\n${p.message ?? "(no text)"}`;
          })
          .join("\n\n---\n\n");
      })
  );

  server.registerTool(
    "facebook_delete_post",
    {
      title: "Delete a Facebook Page post",
      description: "Delete a published or scheduled post by its id (from facebook_publish_post or facebook_list_posts). Cannot be undone: ask first.",
      inputSchema: { id: z.string().describe("e.g. 1234567890_9876543210"), page },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        // A post id starts with its Page id; a video id does not, so the Page can be named.
        const owner = args.page ?? (args.id.includes("_") ? args.id.split("_")[0] : undefined);
        await deletePost(await requirePage(owner), args.id);
        return `Deleted ${args.id}.`;
      })
  );
}
