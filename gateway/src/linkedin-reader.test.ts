import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { registerLinkedInTools } = await import("linkedin-mcp/tools");
const { parsePostUrn } = await import("linkedin-mcp/post-link");
const { collectMedia, isLinkedInMediaUrl } = await import("linkedin-mcp/reader");

const URN = "urn:li:activity:7100000000000000001";
const LINK = `https://www.linkedin.com/feed/update/${URN}/`;
const IMG = "https://media.licdn.com/dms/image/v2/abc/feedshare-shrink_800/0/1?e=1&t=x";

const realFetch = globalThis.fetch;
let calls: { url: URL; init: any; body: any }[] = [];
let answer: () => Response;
beforeEach(() => {
  process.env.APIFY_TOKEN = "apify-secret";
  calls = [];
  globalThis.fetch = async (url: any, init: any = {}) => {
    calls.push({ url: new URL(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    return answer();
  };
});
after(() => void (globalThis.fetch = realFetch));

const server = new McpServer({ name: "test", version: "0" });
registerLinkedInTools(server);
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "test", version: "0" });
await Promise.all([server.connect(a), client.connect(b)]);
async function call(name: string, args: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: args });
  return { content: r.content as any[], text: r.content.map((c: any) => c.text ?? "").join("\n") as string, isError: !!r.isError };
}

test("parsePostUrn reads the links LinkedIn gives, refuses the rest", () => {
  for (const s of [
    URN,
    LINK,
    `https://www.linkedin.com/feed/update/${encodeURIComponent(URN)}?utm_source=share`,
    `${LINK}?commentUrn=${encodeURIComponent("urn:li:comment:(activity:7100000000000000001,7100000000000000002)")}`,
    "https://fr.linkedin.com/posts/awa-b_ship-activity-1234567890123-now-activity-7100000000000000001-aB3d?utm_source=share",
  ])
    assert.equal(parsePostUrn(s), URN, s);
  assert.equal(parsePostUrn("https://www.linkedin.com/posts/awa_x-ugcPost-7100000000000000009-Zz"), "urn:li:ugcPost:7100000000000000009");
  for (const s of ["bonjour", "https://lnkd.in/abc", "https://www.linkedin.com/in/awa/", `https://notlinkedin.com/feed/update/${URN}`, "urn:li:person:abc"])
    assert.throws(() => parsePostUrn(s), Error, s);
});

test("search: filters are passed on, cost is capped, media kinds are listed", async () => {
  answer = () =>
    Response.json(
      [
        {
          type: "post",
          linkedinUrl: "https://www.linkedin.com/posts/awa_x-activity-7100000000000000001-Zz",
          content: "Notre MVP est en ligne",
          author: { name: "Awa B.", info: "CTO", avatar: { url: "https://media.licdn.com/dms/image/v2/z/profile-displayphoto-shrink_200/0/1" } },
          postedAt: { date: "2026-12-20T10:00:00.000Z" },
          postImages: [{ url: IMG, width: 1, height: 1 }],
          engagement: { likes: 12, comments: 3, shares: 1 },
        },
        { type: "comment", commentary: "ignored" },
      ],
      { status: 201 }
    );
  const r = await call("linkedin_search_posts", {
    query: '"MCP" AND freelance',
    content_type: "images",
    posted_within: "week",
    sort_by: "date",
    author_keywords: "CTO",
    limit: 5,
  });
  assert.equal(r.isError, false, r.text);
  const { url, init, body } = calls[0];
  assert.equal(url.pathname, "/v2/actors/harvestapi~linkedin-post-search/run-sync-get-dataset-items");
  assert.equal(url.searchParams.get("maxItems"), "5");
  assert.ok(Number(url.searchParams.get("maxTotalChargeUsd")) <= 0.25);
  assert.equal(init.headers.Authorization, "Bearer apify-secret");
  assert.ok(!url.href.includes("apify-secret"), "token not in the address");
  assert.deepEqual(body, {
    searchQueries: ['"MCP" AND freelance'],
    authorKeywords: "CTO",
    contentType: "images",
    postedLimit: "week",
    sortBy: "date",
    maxPosts: 5,
    scrapeComments: false,
    scrapeReactions: false,
  });
  assert.match(r.text, /^\[1\] Awa B\. \(CTO\), 2026-12-20 10:00$/m);
  assert.match(r.text, /12 reactions, 3 comments, 1 reposts/);
  assert.match(r.text, /^Media: image$/m);
  assert.doesNotMatch(r.text, /ignored|\[2\]/);
});

test("get_post: full text, media links, document text", async () => {
  const long = "a".repeat(2000);
  answer = () =>
    Response.json([
      {
        url: LINK,
        text: long,
        authorName: "Awa B.",
        numLikes: 4,
        images: [IMG],
        document: { transcript: "Page 1 : bonjour", pages: ["https://media.licdn.com/dms/image/v2/doc/page-1"] },
      },
    ]);
  const r = await call("linkedin_get_post", { post: URN });
  assert.deepEqual(calls[0].body.urls, [LINK]);
  assert.ok(r.text.includes(long), "not cut");
  assert.ok(r.text.includes(`Media 1 (image): ${IMG}`));
  assert.match(r.text, /Media 2 \(image\)/);
  assert.match(r.text, /Page 1 : bonjour/);
});

test("get_post: an unknown format is shown raw, an empty answer is explained", async () => {
  answer = () => Response.json([{ corps: "champ inconnu" }]);
  assert.match((await call("linkedin_get_post", { post: LINK })).text, /raw data:\n.*champ inconnu/);
  answer = () => Response.json([]);
  const r = await call("linkedin_get_post", { post: LINK });
  assert.ok(r.isError);
  assert.match(r.text, /Only public posts/);
});

test("get_comments: authors, nested replies, links", async () => {
  const c = (id: string, name: string, commentary: string, extra = {}) => ({
    type: "comment",
    linkedinUrl: `${LINK}?commentUrn=${encodeURIComponent(`urn:li:comment:(activity:7100000000000000001,${id})`)}`,
    commentary,
    createdAt: "2026-12-21T08:00:00.000Z",
    numComments: 0,
    reactionTypeCounts: [{ type: "LIKE", count: 2 }, { type: "PRAISE", count: 1 }],
    actor: { name, position: "Dev", author: false },
    ...extra,
  });
  answer = () => Response.json([c("7100000000000000002", "Paul", "Top", { numComments: 1, nested: [c("7100000000000000003", "Awa", "Merci")] })]);
  const r = await call("linkedin_get_comments", { post: LINK, limit: 7 });
  assert.deepEqual(calls[0].body, { posts: [LINK], maxItems: 7, scrapeReplies: false });
  assert.match(r.text, /^Paul \(Dev\), 2026-12-21 08:00, 3 reactions, 1 replies$/m);
  assert.match(r.text, /^    Merci$/m);
  assert.match(r.text, /commentUrn=/);
});

test("without a token, or with an Apify error, the message says what to do", async () => {
  delete process.env.APIFY_TOKEN;
  let r = await call("linkedin_search_posts", { query: "x" });
  assert.match(r.text, /free Apify account/);
  assert.equal(calls.length, 0);
  process.env.APIFY_TOKEN = "apify-secret";
  answer = () => Response.json({ error: { type: "limit", message: "Monthly usage exceeded" } }, { status: 403 });
  r = await call("linkedin_search_posts", { query: "x" });
  assert.ok(r.isError);
  assert.match(r.text, /Monthly usage exceeded.*renews/);
  assert.doesNotMatch(r.text, /apify-secret/);
});

test("media: found by address, profile photos left out", () => {
  const mp4 = "https://dms.licdn.com/playlist/vid/v2/abc/mp4-720p/0/1?e=1";
  const pdf = "https://media.licdn.com/dms/document/media/v2/abc/feedshare-document-pdf-analyzed/0/1";
  const media = collectMedia({
    author: { avatar: { url: IMG } },
    comments: [{ image: IMG }],
    postVideo: { videoUrl: mp4, thumbnailUrl: IMG },
    document: { transcribedDocumentUrl: pdf },
    website: "https://example.com/a.png",
  });
  assert.deepEqual(media, [{ kind: "video", url: mp4 }, { kind: "document", url: pdf }]);
});

test("get_media: images come back visible, other hosts are never fetched", async () => {
  answer = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
  let r = await call("linkedin_get_media", { urls: [IMG] });
  assert.deepEqual(r.content, [{ type: "image", data: "AQID", mimeType: "image/png" }]);
  assert.equal(calls[0].init.redirect, "error");
  assert.ok(!calls[0].init.headers?.Authorization, "no token sent to the file server");

  answer = () => new Response("x", { headers: { "content-type": "video/mp4" } });
  r = await call("linkedin_get_media", { urls: [IMG] });
  assert.match(r.text, /open it in a browser/);

  answer = () => new Response(new Uint8Array(6 * 1024 * 1024), { headers: { "content-type": "image/png" } });
  assert.match((await call("linkedin_get_media", { urls: [IMG] })).text, /too large/);

  calls = [];
  for (const u of ["https://169.254.169.254/x", "https://licdn.com.evil.example/x", "http://media.licdn.com/x", "https://user@media.licdn.com/x"]) {
    assert.equal(isLinkedInMediaUrl(u), false, u);
    await call("linkedin_get_media", { urls: [u] });
  }
  assert.equal(calls.length, 0);
});
