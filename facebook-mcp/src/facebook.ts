import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { loadAccount, type StoredPage } from "./store.js";

export const GRAPH_VERSION = process.env.FACEBOOK_GRAPH_VERSION || "v26.0";
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const GRAPH_VIDEO = `https://graph-video.facebook.com/${GRAPH_VERSION}`;
export const RECONNECT_HINT = process.env.FACEBOOK_RECONNECT_HINT ?? "Reconnect Facebook on the gateway's /admin page";

export const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".bmp": "image/bmp", ".tiff": "image/tiff",
};
const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime" };
const MIN_SCHEDULE_MS = 10 * 60_000;
const MAX_SCHEDULE_MS = 30 * 86400_000;

export class FacebookError extends Error {
  constructor(message: string, public code?: number) {
    super(message);
  }
}

/** Calls the Graph API and turns its error body into a readable message. Never puts the token in the message. */
export async function graph<T>(url: string, init: { method?: string; token?: string; body?: BodyInit } = {}): Promise<T> {
  const res = await fetch(url.startsWith("https://") ? url : GRAPH + url, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: init.token ? { Authorization: `Bearer ${init.token}` } : {},
    body: init.body,
  });
  const data = (await res.json().catch(() => null)) as any;
  if (!res.ok || data?.error) {
    const e = data?.error ?? {};
    let hint = "";
    if (e.code === 190) hint = ` The Facebook access is no longer valid. ${RECONNECT_HINT}.`;
    else if (e.code === 10 || (e.code >= 200 && e.code < 300))
      hint = ` A permission is missing: check that pages_manage_posts and pages_read_engagement are added to the Meta app, then ${RECONNECT_HINT}.`;
    throw new FacebookError(
      `Facebook error (HTTP ${res.status}${e.code ? `, code ${e.code}` : ""}): ${e.error_user_msg ?? e.message ?? "no details"}${hint}`,
      e.code
    );
  }
  return data as T;
}

/** Finds the Page to use: by id or name, or the only one connected. */
export async function requirePage(page?: string): Promise<StoredPage> {
  const account = await loadAccount();
  if (!account?.pages.length) throw new FacebookError(`No Facebook Page connected. ${RECONNECT_HINT}.`);
  const names = account.pages.map((p) => `${p.name} (${p.id})`).join(", ");
  if (page) {
    const wanted = page.trim().toLowerCase();
    const found = account.pages.filter((p) => p.id === wanted || p.name.toLowerCase() === wanted);
    if (found.length === 1) return found[0];
    throw new FacebookError(`${found.length ? "Several Pages are" : "No connected Page is"} called "${page}". Connected Pages: ${names}. Use the id.`);
  }
  if (account.pages.length > 1) throw new FacebookError(`Several Pages are connected, say which one: ${names}.`);
  return account.pages[0];
}

/** Checks the files and tells whether they are photos or a video. */
export async function checkMedia(paths: string[]): Promise<"none" | "images" | "video"> {
  if (!paths.length) return "none";
  const exts = paths.map((p) => extname(p).toLowerCase());
  if (exts.some((x) => x in VIDEO_TYPES)) {
    if (paths.length > 1) throw new FacebookError("Attach either photos or a single video, not both.");
    return "video";
  }
  const bad = exts.find((x) => !(x in IMAGE_TYPES));
  if (bad !== undefined) throw new FacebookError(`Unsupported file type "${bad}". Photos: JPG, PNG, GIF, BMP, TIFF. Video: MP4 or MOV.`);
  if (paths.length > MAX_IMAGES) throw new FacebookError(`At most ${MAX_IMAGES} photos per post.`);
  for (const p of paths) {
    if ((await stat(p)).size > MAX_IMAGE_BYTES) throw new FacebookError(`${basename(p)} is larger than 10 MB, the Facebook limit for a photo.`);
  }
  return "images";
}

/** Returns the UNIX time in seconds, or undefined to publish now. */
export function scheduleTime(iso: string | undefined, now = Date.now()): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new FacebookError(`Invalid date: ${iso}`);
  if (t < now + MIN_SCHEDULE_MS || t > now + MAX_SCHEDULE_MS) {
    throw new FacebookError("Facebook only schedules posts between 10 minutes and 30 days from now.");
  }
  return Math.floor(t / 1000);
}

export interface PublishInput {
  page: StoredPage;
  text?: string;
  link?: string;
  media_paths?: string[];
  alt_texts?: string[];
  scheduled_at?: string;
}

export async function publishPost(input: PublishInput): Promise<{ id: string; url: string }> {
  const { page, text, link } = input;
  const token = page.access_token;
  const paths = input.media_paths ?? [];
  if (!text?.trim() && !link && !paths.length) throw new FacebookError("Give a text, a link or a file.");
  if (link && paths.length) throw new FacebookError("Facebook shows either a link card or files. Put the link in the text instead.");
  const at = scheduleTime(input.scheduled_at);
  const kind = await checkMedia(paths);

  if (kind === "video") {
    const form = new FormData();
    if (text) form.set("description", text);
    if (at) {
      form.set("published", "false");
      form.set("scheduled_publish_time", String(at));
    }
    form.set("source", await fileBlob(paths[0], VIDEO_TYPES), basename(paths[0]));
    const { id } = await graph<{ id: string }>(`${GRAPH_VIDEO}/${page.id}/videos`, { token, body: form });
    return { id, url: `https://www.facebook.com/${page.id}/videos/${id}` };
  }

  const body = new URLSearchParams();
  if (text) body.set("message", text);
  if (link) body.set("link", link);
  if (at) {
    body.set("published", "false");
    body.set("scheduled_publish_time", String(at));
    body.set("unpublished_content_type", "SCHEDULED");
  }
  // Photos go up unpublished first, then the post attaches them. Facebook drops the ones never attached.
  for (const [i, path] of paths.entries()) {
    const form = new FormData();
    form.set("published", "false");
    if (at) form.set("temporary", "true");
    if (input.alt_texts?.[i]) form.set("alt_text_custom", input.alt_texts[i]);
    form.set("source", await fileBlob(path, IMAGE_TYPES), basename(path));
    const photo = await graph<{ id: string }>(`/${page.id}/photos`, { token, body: form });
    body.set(`attached_media[${i}]`, JSON.stringify({ media_fbid: photo.id }));
  }
  const { id } = await graph<{ id: string }>(`/${page.id}/feed`, { token, body });
  // The post exists from here on: a failure to read its link must not look like a failure to publish.
  const link_ = await graph<{ permalink_url?: string }>(`/${id}?fields=permalink_url`, { token }).catch(() => null);
  return { id, url: link_?.permalink_url ?? `https://www.facebook.com/${id}` };
}

function fileBlob(path: string, types: Record<string, string>): Promise<Blob> {
  return openAsBlob(path, { type: types[extname(path).toLowerCase()] });
}

export async function deletePost(page: StoredPage, id: string): Promise<void> {
  if (!/^\d+(_\d+)?$/.test(id)) throw new FacebookError(`Not a Facebook post id: ${id}`);
  await graph(`/${id}`, { method: "DELETE", token: page.access_token });
}

export interface PagePost {
  id: string;
  message?: string;
  created_time?: string;
  scheduled_publish_time?: number;
  permalink_url?: string;
}

export async function listPosts(page: StoredPage, scheduled: boolean, limit: number): Promise<PagePost[]> {
  const edge = scheduled ? "scheduled_posts" : "published_posts";
  const fields = "id,message,created_time,permalink_url" + (scheduled ? ",scheduled_publish_time" : "");
  const r = await graph<{ data: PagePost[] }>(`/${page.id}/${edge}?fields=${fields}&limit=${limit}`, { token: page.access_token });
  return r.data;
}

/** Asks Facebook whether the stored access still works. */
export async function checkPage(page: StoredPage): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await graph(`/${page.id}?fields=id,name`, { token: page.access_token });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}
