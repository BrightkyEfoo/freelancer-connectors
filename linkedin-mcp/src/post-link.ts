import { LinkedInError } from "./linkedin.js";

const POST_URN = /urn:li:(?:activity|share|ugcPost):\d+/;

/** Reads a post's URN from a LinkedIn link (Copy link) or a URN. A link to a comment gives its post. */
export function parsePostUrn(input: string): string {
  const raw = input.trim();
  if (/^urn:li:/.test(raw)) {
    if (POST_URN.exec(raw)?.[0] === raw) return raw;
    throw new LinkedInError(`Not a post URN: ${raw}`);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkedInError("Give the link of a LinkedIn post, or its URN.");
  }
  if (url.hostname === "lnkd.in") {
    throw new LinkedInError("Short lnkd.in links can't be read. Open the link and copy the full linkedin.com address.");
  }
  if (url.hostname !== "linkedin.com" && !url.hostname.endsWith(".linkedin.com")) {
    throw new LinkedInError(`Not a LinkedIn link: ${raw}`);
  }

  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Malformed escape: match on the raw path.
  }
  const inPath = POST_URN.exec(path);
  if (inPath) return inPath[0];
  // /posts/<author>_<slug>-activity-<id>-<suffix>. Last match: the slug is free text.
  const slug = path.startsWith("/posts/") ? [...path.matchAll(/-(activity|share|ugcPost)-(\d{10,})(?=-|\/|$)/g)].pop() : undefined;
  if (slug) return `urn:li:${slug[1]}:${slug[2]}`;
  throw new LinkedInError("No post found in this link. On LinkedIn, use the post's ··· menu then 'Copy link to post'.");
}
