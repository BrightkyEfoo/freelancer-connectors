import { LinkedInError } from "./linkedin.js";
import { parseTarget } from "./comments.js";

/**
 * Searching and reading posts. LinkedIn's official API doesn't offer it to self-serve apps, so this
 * goes through public scrapers on Apify. The user's LinkedIn account and token are never involved.
 * The free Apify plan (monthly credit, no card) is enough for personal use.
 */
const APIFY = "https://api.apify.com/v2/actors";
const SEARCH_ACTOR = "harvestapi~linkedin-post-search";
const COMMENTS_ACTOR = "harvestapi~linkedin-post-comments";
const POST_ACTOR = "supreme_coder~linkedin-post";
/** Cost ceiling of a single call, in USD, whatever the actor does. */
const MAX_CHARGE_USD = 0.25;
const RUN_TIMEOUT_S = 150;

export const READER_SETUP =
  "Reading LinkedIn posts is not set up: create a free Apify account (https://console.apify.com/sign-up, no card needed), " +
  "copy the API token from Settings > API & Integrations, and set APIFY_TOKEN in the server's environment (.env), then restart it.";

async function runActor(actor: string, input: unknown, maxItems: number): Promise<any[]> {
  const token = process.env.APIFY_TOKEN?.trim();
  if (!token) throw new LinkedInError(READER_SETUP);
  const q = new URLSearchParams({
    timeout: String(RUN_TIMEOUT_S),
    maxItems: String(maxItems),
    maxTotalChargeUsd: String(MAX_CHARGE_USD),
  });
  let res: Response;
  try {
    res = await fetch(`${APIFY}/${actor}/run-sync-get-dataset-items?${q}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout((RUN_TIMEOUT_S + 20) * 1000),
    });
  } catch (e: any) {
    if (e?.name === "TimeoutError") throw new LinkedInError("Apify took too long. Try again with a smaller limit.");
    throw new LinkedInError(`Apify can't be reached: ${e?.message ?? e}`);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { type?: string; message?: string } } | null;
    let hint = "";
    if (res.status === 401) hint = " Check APIFY_TOKEN.";
    if (res.status === 402 || res.status === 403)
      hint = " If the free monthly credit is used up, it renews with the next monthly cycle: see https://console.apify.com/billing. Don't suggest paying.";
    if (res.status === 408) hint = " Try again with a smaller limit.";
    throw new LinkedInError(`Apify refused (HTTP ${res.status}): ${body?.error?.message ?? body?.error?.type ?? "no detail"}.${hint}`, res.status);
  }
  const items = await res.json();
  return Array.isArray(items) ? items : [];
}

// ---------- search ----------
export const CONTENT_TYPES = ["all", "videos", "images", "jobs", "live_videos", "documents", "collaborative_articles"] as const;
export const POSTED_WITHIN = ["any", "1h", "24h", "week", "month", "3months", "6months", "year"] as const;

export interface SearchInput {
  query: string;
  author_urls?: string[];
  author_companies?: string[];
  author_keywords?: string;
  author_industry_ids?: string[];
  mentioning_companies?: string[];
  content_type?: (typeof CONTENT_TYPES)[number];
  posted_within?: (typeof POSTED_WITHIN)[number];
  posted_before?: string;
  sort_by?: "relevance" | "date";
  limit: number;
}

export async function searchPosts(i: SearchInput): Promise<Post[]> {
  // undefined fields are dropped by JSON.stringify.
  const items = await runActor(
    SEARCH_ACTOR,
    {
      searchQueries: [i.query],
      authorUrls: i.author_urls,
      authorsCompanies: i.author_companies,
      authorKeywords: i.author_keywords,
      authorsIndustryId: i.author_industry_ids,
      mentioningCompany: i.mentioning_companies,
      contentType: i.content_type,
      postedLimit: i.posted_within,
      postedLimitDate: i.posted_before,
      sortBy: i.sort_by,
      maxPosts: i.limit,
      scrapeComments: false,
      scrapeReactions: false,
    },
    i.limit
  );
  return items.filter((x) => !x?.type || x.type === "post").map(toPost);
}

// ---------- one post ----------
export async function readPost(target: string): Promise<Post> {
  const url = postLink(target);
  const [item] = await runActor(
    POST_ACTOR,
    { urls: [url], limitPerSource: 1, deepScrape: true, fetchDocumentDetails: true, numComments: 0, numLikes: 0 },
    1
  );
  if (!item || item.error) throw new LinkedInError("This post could not be read. Only public posts can be: it may be limited to the author's network, or deleted.");
  const post = toPost(item);
  return { ...post, url: post.url || url };
}

const postLink = (target: string) => `https://www.linkedin.com/feed/update/${parseTarget(target).post}/`;

// ---------- comments ----------
export interface PostComment {
  url: string;
  author: string;
  headline: string;
  date: string;
  text: string;
  reactions: number;
  replyCount: number;
  isPostAuthor: boolean;
  replies: PostComment[];
}

export async function readComments(target: string, limit: number, replies: boolean): Promise<PostComment[]> {
  const items = await runActor(COMMENTS_ACTOR, { posts: [postLink(target)], maxItems: limit, scrapeReplies: replies }, limit);
  return items.filter((x) => typeof x?.commentary === "string").map(toComment);
}

function toComment(c: any): PostComment {
  // The name of the nested list isn't documented: take whichever array holds comments.
  const nested = Object.values(c).find((v): v is any[] => Array.isArray(v) && typeof (v[0] as any)?.commentary === "string") ?? [];
  return {
    url: str(c.linkedinUrl),
    author: str(c.actor?.name),
    headline: str(c.actor?.position),
    date: str(c.createdAt).slice(0, 16).replace("T", " "),
    text: c.commentary,
    reactions: (Array.isArray(c.reactionTypeCounts) ? c.reactionTypeCounts : []).reduce((n: number, r: any) => n + (Number(r?.count) || 0), 0),
    replyCount: Number(c.numComments) || 0,
    isPostAuthor: c.actor?.author === true,
    replies: nested.map(toComment),
  };
}

// ---------- normalisation ----------
export interface Media {
  kind: "image" | "video" | "document";
  url: string;
}
export interface Post {
  url: string;
  author: string;
  headline: string;
  date: string;
  text: string;
  likes?: number;
  comments?: number;
  shares?: number;
  link?: string;
  media: Media[];
  /** Text of an attached document, when the source gives it. */
  transcript?: string;
  repostOf?: Post;
  /** Raw answer, only when no text was recognised in it. */
  raw?: string;
}

const str = (...vals: unknown[]): string => (vals.find((v) => typeof v === "string" && v.trim()) as string | undefined)?.trim() ?? "";
const num = (...vals: unknown[]): number | undefined => vals.find((v) => typeof v === "number") as number | undefined;

/** The two post sources name their fields differently, and one doesn't document them: accept both. */
export function toPost(x: any): Post {
  const a = typeof x.author === "object" && x.author ? x.author : {};
  const text = str(x.content, x.text, x.commentary);
  const inner = [x.repost, x.resharedPost].find((r) => r && typeof r === "object");
  const media = collectMedia(x);
  return {
    url: str(x.linkedinUrl, x.url, x.socialContent?.shareUrl),
    author: str(a.name, x.authorName, [a.firstName, a.lastName].filter(Boolean).join(" ")),
    headline: str(a.info, a.headline, a.occupation, x.authorHeadline),
    date: str(x.postedAt?.date, x.postedAtISO, x.postedAt, x.timeSincePosted).slice(0, 16).replace("T", " "),
    text,
    likes: num(x.engagement?.likes, x.numLikes),
    comments: num(x.engagement?.comments, x.numComments),
    shares: num(x.engagement?.shares, x.numShares),
    link: str(x.article?.link, x.article?.url) || undefined,
    media,
    transcript: findTranscript(x.document) || undefined,
    repostOf: inner ? toPost(inner) : undefined,
    raw: text || inner || media.length ? undefined : JSON.stringify(x).slice(0, 6000),
  };
}

/** Only LinkedIn's own file servers. */
export function isLinkedInMediaUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.port && !u.username && (u.hostname === "licdn.com" || u.hostname.endsWith(".licdn.com"));
  } catch {
    return false;
  }
}

// People and unrelated content around the post, not its media.
const SKIP_KEY = /author|actor|avatar|picture|logo|profile|reaction|comment|likes|repost|reshare|collaborator|thumbnail/i;

/** Finds the post's files by their LinkedIn address rather than by field name. */
export function collectMedia(post: unknown): Media[] {
  const found = new Map<string, Media>();
  const add = (kind: Media["kind"], url: string) => found.set(url.split("?")[0], { kind, url });
  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > 8) return;
    if (typeof v === "string") {
      if (!isLinkedInMediaUrl(v)) return;
      const p = new URL(v).pathname;
      if (/displayphoto|company-logo|displaybackground/i.test(p)) return;
      if (/\/playlist\/|\.mp4|\.m3u8/i.test(p) || (/video/i.test(path) && !/\/image/i.test(p))) return add("video", v);
      if (/\.pdf|transcribed/i.test(p) || /pdf|transcribedDocumentUrl/i.test(path)) return add("document", v);
      if (/\/image|\.(jpe?g|png|gif|webp)$/i.test(p) || /image|page/i.test(path)) return add("image", v);
      return add("document", v);
    }
    if (Array.isArray(v)) return v.forEach((e) => walk(e, path, depth + 1));
    if (v && typeof v === "object") {
      for (const [k, e] of Object.entries(v)) if (!SKIP_KEY.test(k)) walk(e, `${path}.${k}`, depth + 1);
    }
  };
  walk(post, "", 0);
  return [...found.values()];
}

function findTranscript(doc: any): string {
  if (!doc || typeof doc !== "object") return "";
  const parts: string[] = [];
  const walk = (v: any, key: string) => {
    if (typeof v === "string") {
      if (/transcript/i.test(key) && !/^https?:/.test(v)) parts.push(v);
    } else if (Array.isArray(v)) v.forEach((e) => walk(e, key));
    else if (v && typeof v === "object") for (const [k, e] of Object.entries(v)) walk(e, /transcript/i.test(key) ? key : k);
  };
  walk(doc, "");
  return parts.join("\n").slice(0, 20_000);
}

// ---------- media ----------
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Downloads a post image so Claude can see it. Null when the file isn't an image. */
export async function fetchImage(url: string): Promise<{ data: string; mimeType: string } | null> {
  if (!isLinkedInMediaUrl(url)) throw new LinkedInError("Only media links from LinkedIn posts (licdn.com) are accepted.");
  // No redirects: the host check above would not cover the next address.
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new LinkedInError(`The file is no longer available (HTTP ${res.status}). These links expire: read the post again to get fresh ones.`);
  }
  const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType)) {
    await res.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body!) {
    size += c.length;
    if (size > MAX_IMAGE_BYTES) throw new LinkedInError("Image too large (max 5 MB).");
    chunks.push(c);
  }
  return { data: Buffer.concat(chunks).toString("base64"), mimeType };
}
