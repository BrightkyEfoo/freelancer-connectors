import { API, LinkedInError, RECONNECT_HINT, fail, headers, requireToken } from "./linkedin.js";

/** LinkedIn's own limit in the comment box. The API docs don't state one. */
export const MAX_COMMENT_LENGTH = 1250;

export interface CommentTarget {
  /** Post URN, e.g. urn:li:activity:123 */
  post: string;
  /** Top-level comment to reply to, e.g. urn:li:comment:(urn:li:activity:123,456) */
  comment?: string;
}

const POST_URN = /urn:li:(activity|share|ugcPost):(\d+)/;
// Also matches the shapes used in links: (activity:1,2) and fsd_comment:(2,urn:li:activity:1).
const COMMENT_URN = /urn:li:comment:\((?:urn:li:)?(activity|share|ugcPost):(\d+),(\d+)\)/;
const DASH_COMMENT_URN = /urn:li:fsd_comment:\((\d+),(?:urn:li:)?(activity|share|ugcPost):(\d+)\)/;

function commentIn(s: string): CommentTarget | null {
  let m = COMMENT_URN.exec(s);
  if (m) return target(m[1], m[2], m[3]);
  m = DASH_COMMENT_URN.exec(s);
  return m ? target(m[2], m[3], m[1]) : null;
}

function target(kind: string, postId: string, commentId: string): CommentTarget {
  const post = `urn:li:${kind}:${postId}`;
  return { post, comment: `urn:li:comment:(${post},${commentId})` };
}

/** Reads a post or comment from a LinkedIn link (Copy link) or a URN. */
export function parseTarget(input: string): CommentTarget {
  const raw = input.trim();
  if (/^urn:li:/.test(raw)) {
    const c = commentIn(raw);
    if (c) return c;
    const p = POST_URN.exec(raw);
    if (p && p[0] === raw) return { post: raw };
    throw new LinkedInError(`Not a post or comment URN: ${raw}`);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkedInError("Give the link of a LinkedIn post or comment, or its URN.");
  }
  if (url.hostname === "lnkd.in") {
    throw new LinkedInError("Short lnkd.in links can't be read. Open the link and copy the full linkedin.com address.");
  }
  if (url.hostname !== "linkedin.com" && !url.hostname.endsWith(".linkedin.com")) {
    throw new LinkedInError(`Not a LinkedIn link: ${raw}`);
  }

  // For a link to a reply, commentUrn is the top-level comment: replies only go one level deep.
  for (const key of ["commentUrn", "dashCommentUrn"]) {
    const c = commentIn(url.searchParams.get(key) ?? "");
    if (c) return c;
  }
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Malformed escape: match on the raw path.
  }
  const inPath = POST_URN.exec(path);
  if (inPath) return { post: inPath[0] };
  // /posts/<author>_<slug>-activity-<id>-<suffix>. Last match: the slug is free text.
  const slug = path.startsWith("/posts/") ? [...path.matchAll(/-(activity|share|ugcPost)-(\d{10,})(?=-|\/|$)/g)].pop() : undefined;
  if (slug) return { post: `urn:li:${slug[1]}:${slug[2]}` };
  throw new LinkedInError(
    "No post found in this link. On LinkedIn, use the post's ··· menu then 'Copy link to post' (or 'Copy link to comment')."
  );
}

// Comments go through /v2: with only the self-serve w_member_social scope, the versioned
// /rest/socialActions endpoint is reported to answer 403 (partnerApiSocialActions.CREATE).
const commentsUrl = (urn: string) => `${API}/v2/socialActions/${encodeURIComponent(urn)}/comments`;

async function failComment(res: Response, what: string): Promise<never> {
  if (res.status === 403) {
    const body = await res.text().catch(() => "");
    throw new LinkedInError(
      `${what} was refused by LinkedIn (HTTP 403): ${body.slice(0, 500)} ` +
        "Either the author restricts comments on this post, or the app lacks the right to comment. " +
        `If publishing posts still works, signing in again won't help; otherwise: ${RECONNECT_HINT}.`,
      403
    );
  }
  if (res.status === 429) {
    throw new LinkedInError(`${what}: LinkedIn's comment rate limit is reached. Wait a few minutes; don't retry in a loop.`, 429);
  }
  return fail(res, what);
}

export interface CommentResult {
  urn: string;
  url: string;
}

export async function createComment(where: CommentTarget, text: string): Promise<CommentResult> {
  if (!text.trim()) throw new LinkedInError("The comment is empty.");
  if (text.length > MAX_COMMENT_LENGTH) {
    throw new LinkedInError(`Comment is ${text.length} characters; LinkedIn allows ${MAX_COMMENT_LENGTH}.`);
  }
  const token = await requireToken();
  const res = await fetch(commentsUrl(where.comment ?? where.post), {
    method: "POST",
    headers: headers(token.access_token, { "Content-Type": "application/json" }),
    // Plain text here, unlike posts: no "little text" escaping.
    body: JSON.stringify({
      actor: token.person_urn,
      object: where.post,
      message: { text },
      ...(where.comment ? { parentComment: where.comment } : {}),
    }),
  });
  if (!res.ok) await failComment(res, "Commenting");

  // The comment is live from here on: never throw, or the caller could post it twice.
  const body = (await res.json().catch(() => ({}))) as { commentUrn?: string; id?: string };
  const id = body.id ?? res.headers.get("x-restli-id") ?? "";
  const created = commentIn(body.commentUrn ?? "") ?? (/^\d+$/.test(id) ? commentIn(`urn:li:comment:(${where.post},${id})`) : null);
  if (!created?.comment) return { urn: "", url: `https://www.linkedin.com/feed/update/${where.post}/` };
  const q = new URLSearchParams({ commentUrn: created.comment.replace("(urn:li:", "(") });
  return { urn: created.comment, url: `https://www.linkedin.com/feed/update/${created.post}/?${q}` };
}

export async function deleteComment(where: CommentTarget): Promise<void> {
  if (!where.comment) throw new LinkedInError("This points to a post, not a comment. Give the comment's URN or link.");
  const token = await requireToken();
  const id = where.comment.slice(where.comment.lastIndexOf(",") + 1, -1);
  const res = await fetch(`${commentsUrl(where.post)}/${id}?actor=${encodeURIComponent(token.person_urn)}`, {
    method: "DELETE",
    headers: headers(token.access_token),
  });
  if (!res.ok) await failComment(res, "Deleting the comment");
}
