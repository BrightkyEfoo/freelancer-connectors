import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { loadToken, type StoredToken } from "./store.js";

export const API = "https://api.linkedin.com";
// Versioned API month (YYYYMM). LinkedIn retires versions after about a year.
export const LINKEDIN_VERSION = process.env.LINKEDIN_VERSION ?? "202608";
export const MAX_POST_LENGTH = 3000;
export const RECONNECT_HINT =
  process.env.LINKEDIN_RECONNECT_HINT ?? "Run `npm run auth` in the linkedin-mcp folder";

export class LinkedInError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

export async function requireToken(): Promise<StoredToken> {
  const token = await loadToken();
  if (!token) {
    throw new LinkedInError(
      `Not connected to LinkedIn. ${RECONNECT_HINT}.`
    );
  }
  if (Date.now() >= token.expires_at) {
    throw new LinkedInError(
      `The LinkedIn token has expired (tokens last 60 days). ${RECONNECT_HINT}.`
    );
  }
  return token;
}

export function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "LinkedIn-Version": LINKEDIN_VERSION,
    "X-Restli-Protocol-Version": "2.0.0",
    ...extra,
  };
}

export async function fail(res: Response, what: string): Promise<never> {
  const body = await res.text().catch(() => "");
  let hint = "";
  if (res.status === 401) hint = ` The token is invalid or revoked. ${RECONNECT_HINT}.`;
  if (res.status === 403)
    hint = ` Check that the app has the 'Share on LinkedIn' product and that you signed in again after adding it (${RECONNECT_HINT}).`;
  if (res.status === 426)
    hint = ` LinkedIn-Version ${LINKEDIN_VERSION} is retired: set LINKEDIN_VERSION to a recent YYYYMM.`;
  throw new LinkedInError(`${what} failed (HTTP ${res.status}): ${body.slice(0, 500)}${hint}`, res.status);
}

/**
 * Posts API commentary uses LinkedIn's "little text" format, where some characters
 * are reserved. Unescaped, they can silently truncate the post. We escape them all
 * except '#', so that hashtags typed as plain text keep working.
 */
export function escapeCommentary(text: string): string {
  return text.replace(/[\\|{}@\[\]()<>*_~]/g, (c) => `\\${c}`);
}

const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
};
const VIDEO_EXT = new Set([".mp4", ".mov"]);
const DOC_EXT = new Set([".pdf", ".ppt", ".pptx", ".doc", ".docx"]);

export type MediaKind = "image" | "video" | "document";

export function mediaKind(path: string): MediaKind {
  const ext = extname(path).toLowerCase();
  if (IMAGE_MIME[ext]) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  if (DOC_EXT.has(ext)) return "document";
  throw new LinkedInError(
    `Unsupported file type for ${path}. Images: JPG/PNG/GIF. Video: MP4/MOV. Documents (carousel): PDF/PPT(X)/DOC(X).`
  );
}

async function initUpload(token: StoredToken, resource: "images" | "documents" | "videos", extra = {}) {
  const res = await fetch(`${API}/rest/${resource}?action=initializeUpload`, {
    method: "POST",
    headers: headers(token.access_token, { "Content-Type": "application/json" }),
    body: JSON.stringify({ initializeUploadRequest: { owner: token.person_urn, ...extra } }),
  });
  if (!res.ok) await fail(res, `${resource} upload init`);
  return ((await res.json()) as { value: any }).value;
}

async function putBytes(token: StoredToken, url: string, body: Buffer, contentType: string): Promise<Response> {
  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": contentType },
    body: new Uint8Array(body),
  });
  if (!res.ok) await fail(res, "File upload");
  return res;
}

export async function uploadImage(token: StoredToken, path: string): Promise<string> {
  const mime = IMAGE_MIME[extname(path).toLowerCase()];
  const data = await readFile(path);
  const v = await initUpload(token, "images");
  await putBytes(token, v.uploadUrl, data, mime);
  return v.image as string;
}

export async function uploadDocument(token: StoredToken, path: string): Promise<string> {
  const data = await readFile(path);
  if (data.length > 100 * 1024 * 1024) throw new LinkedInError("Documents must be under 100 MB.");
  const v = await initUpload(token, "documents");
  await putBytes(token, v.uploadUrl, data, "application/octet-stream");
  return v.document as string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadVideo(token: StoredToken, path: string, waitMs = 180_000): Promise<string> {
  const data = await readFile(path);
  if (data.length > 500 * 1024 * 1024) throw new LinkedInError("Videos must be under 500 MB.");
  const v = await initUpload(token, "videos", {
    fileSizeBytes: data.length,
    uploadCaptions: false,
    uploadThumbnail: false,
  });
  const etags: string[] = [];
  for (const part of v.uploadInstructions as { uploadUrl: string; firstByte: number; lastByte: number }[]) {
    const res = await putBytes(token, part.uploadUrl, data.subarray(part.firstByte, part.lastByte + 1), "application/octet-stream");
    const etag = res.headers.get("etag");
    if (!etag) throw new LinkedInError("Video upload: LinkedIn returned no ETag for a part.");
    etags.push(etag);
  }
  const fin = await fetch(`${API}/rest/videos?action=finalizeUpload`, {
    method: "POST",
    headers: headers(token.access_token, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken ?? "", uploadedPartIds: etags },
    }),
  });
  if (!fin.ok) await fail(fin, "Video upload finalize");

  // Wait for LinkedIn to finish processing, otherwise the post can be rejected.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const st = await fetch(`${API}/rest/videos/${encodeURIComponent(v.video)}`, { headers: headers(token.access_token) });
    if (st.ok) {
      const status = ((await st.json()) as { status?: string }).status;
      if (status === "AVAILABLE") return v.video;
      if (status === "PROCESSING_FAILED") throw new LinkedInError("LinkedIn could not process the video.");
    }
    await sleep(4000);
  }
  throw new LinkedInError("The video is still processing on LinkedIn. Try publishing again in a minute.");
}

export interface PublishInput {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  media_paths?: string[];
  media_title?: string;
  alt_texts?: string[];
  article_url?: string;
  article_title?: string;
}

export interface PublishResult {
  urn: string;
  url: string;
}

/** Validates the media combination and returns its kind (or null for none). */
export function checkMedia(paths: string[] = [], article_url?: string): MediaKind | null {
  if (!paths.length) return null;
  if (article_url) throw new LinkedInError("A post can have media or an article link, not both.");
  const kinds = new Set(paths.map(mediaKind));
  if (kinds.size > 1) throw new LinkedInError("Don't mix images, videos and documents in one post.");
  const kind = [...kinds][0];
  if (kind === "image" && paths.length > 20) throw new LinkedInError("At most 20 images per post.");
  if (kind !== "image" && paths.length > 1) throw new LinkedInError(`Only one ${kind} per post.`);
  return kind;
}

export async function publishPost(input: PublishInput): Promise<PublishResult> {
  if (input.text.length > MAX_POST_LENGTH) {
    throw new LinkedInError(`Post is ${input.text.length} characters; LinkedIn allows ${MAX_POST_LENGTH}.`);
  }
  const paths = input.media_paths ?? [];
  const kind = checkMedia(paths, input.article_url);
  if (kind === "document" && !input.media_title) {
    throw new LinkedInError("A document (carousel) post needs media_title, shown above the document.");
  }
  const token = await requireToken();

  const body: Record<string, unknown> = {
    author: token.person_urn,
    commentary: escapeCommentary(input.text),
    visibility: input.visibility,
    distribution: {
      feedDistribution: "MAIN_FEED",
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };

  const alt = (i: number) => (input.alt_texts?.[i] ? { altText: input.alt_texts[i] } : {});
  const title = input.media_title ? { title: input.media_title } : {};
  if (kind === "image" && paths.length === 1) {
    body.content = { media: { id: await uploadImage(token, paths[0]), ...alt(0) } };
  } else if (kind === "image") {
    const images = [];
    for (const [i, p] of paths.entries()) images.push({ id: await uploadImage(token, p), ...alt(i) });
    body.content = { multiImage: { images } };
  } else if (kind === "video") {
    body.content = { media: { id: await uploadVideo(token, paths[0]), ...title } };
  } else if (kind === "document") {
    body.content = { media: { id: await uploadDocument(token, paths[0]), ...title } };
  } else if (input.article_url) {
    body.content = {
      article: { source: input.article_url, ...(input.article_title ? { title: input.article_title } : {}) },
    };
  }

  const res = await fetch(`${API}/rest/posts`, {
    method: "POST",
    headers: headers(token.access_token, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) await fail(res, "Publishing the post");
  const urn = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? "";
  return { urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : "" };
}

export async function deletePost(urn: string): Promise<void> {
  const token = await requireToken();
  const res = await fetch(`${API}/rest/posts/${encodeURIComponent(urn)}`, {
    method: "DELETE",
    headers: headers(token.access_token),
  });
  if (!res.ok && res.status !== 204) await fail(res, "Deleting the post");
}

export async function fetchUserInfo(accessToken: string): Promise<{ sub: string; name?: string; email?: string }> {
  const res = await fetch(`${API}/v2/userinfo`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) await fail(res, "Reading the LinkedIn profile");
  return (await res.json()) as { sub: string; name?: string; email?: string };
}
