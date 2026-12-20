import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { loadToken, type StoredToken } from "./store.js";

const API = "https://api.linkedin.com";
// Versioned API month (YYYYMM). LinkedIn retires versions after about a year.
export const LINKEDIN_VERSION = process.env.LINKEDIN_VERSION ?? "202608";
export const MAX_POST_LENGTH = 3000;

export class LinkedInError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

export async function requireToken(): Promise<StoredToken> {
  const token = await loadToken();
  if (!token) {
    throw new LinkedInError(
      "Not connected to LinkedIn. Run `npm run auth` in the linkedin-mcp folder first."
    );
  }
  if (Date.now() >= token.expires_at) {
    throw new LinkedInError(
      "The LinkedIn token has expired (tokens last 60 days). Run `npm run auth` again."
    );
  }
  return token;
}

function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "LinkedIn-Version": LINKEDIN_VERSION,
    "X-Restli-Protocol-Version": "2.0.0",
    ...extra,
  };
}

async function fail(res: Response, what: string): Promise<never> {
  const body = await res.text().catch(() => "");
  let hint = "";
  if (res.status === 401) hint = " The token is invalid or revoked: run `npm run auth` again.";
  if (res.status === 403)
    hint =
      " Check that the app has the 'Share on LinkedIn' product and that you signed in again after adding it.";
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

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
};

export async function uploadImage(token: StoredToken, path: string): Promise<string> {
  const mime = MIME[extname(path).toLowerCase()];
  if (!mime) throw new LinkedInError(`Unsupported image type for ${path}. Use JPG, PNG or GIF.`);
  const data = await readFile(path);

  const init = await fetch(`${API}/rest/images?action=initializeUpload`, {
    method: "POST",
    headers: headers(token.access_token, { "Content-Type": "application/json" }),
    body: JSON.stringify({ initializeUploadRequest: { owner: token.person_urn } }),
  });
  if (!init.ok) await fail(init, "Image upload init");
  const { value } = (await init.json()) as { value: { uploadUrl: string; image: string } };

  const put = await fetch(value.uploadUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": mime },
    body: data,
  });
  if (!put.ok) await fail(put, "Image upload");
  return value.image;
}

export interface PublishInput {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  image_path?: string;
  image_alt?: string;
  article_url?: string;
  article_title?: string;
}

export interface PublishResult {
  urn: string;
  url: string;
}

export async function publishPost(input: PublishInput): Promise<PublishResult> {
  if (input.text.length > MAX_POST_LENGTH) {
    throw new LinkedInError(`Post is ${input.text.length} characters; LinkedIn allows ${MAX_POST_LENGTH}.`);
  }
  if (input.image_path && input.article_url) {
    throw new LinkedInError("A post can have an image or an article link, not both.");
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

  if (input.image_path) {
    const image = await uploadImage(token, input.image_path);
    body.content = { media: { id: image, ...(input.image_alt ? { altText: input.image_alt } : {}) } };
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
