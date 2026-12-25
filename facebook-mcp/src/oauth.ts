import { FacebookError, GRAPH_VERSION, graph } from "./facebook.js";
import { saveAccount, type FacebookAccount, type StoredPage } from "./store.js";

// business_management is part of Meta's "Manage everything on your Page" use case.
export const FACEBOOK_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "business_management"];

/** With "Facebook Login for Business", permissions come from a configuration (configId) instead of a scope list. */
export function facebookAuthUrl(opts: { appId: string; redirectUri: string; state: string; configId?: string }): string {
  const q = new URLSearchParams({ client_id: opts.appId, redirect_uri: opts.redirectUri, state: opts.state, response_type: "code" });
  if (opts.configId) q.set("config_id", opts.configId);
  else q.set("scope", FACEBOOK_SCOPES.join(","));
  return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${q}`;
}

/** Exchanges the code for a long-lived user token, then stores the token of each Page (the user token is not kept). */
export async function exchangeFacebookCode(opts: {
  code: string;
  redirectUri: string;
  appId: string;
  appSecret: string;
}): Promise<FacebookAccount> {
  const app = { client_id: opts.appId, client_secret: opts.appSecret };
  const short = await graph<{ access_token: string }>(
    "/oauth/access_token?" + new URLSearchParams({ ...app, redirect_uri: opts.redirectUri, code: opts.code })
  );
  const long = await graph<{ access_token: string }>(
    "/oauth/access_token?" + new URLSearchParams({ ...app, grant_type: "fb_exchange_token", fb_exchange_token: short.access_token })
  );
  const token = long.access_token;
  const me = await graph<{ name?: string }>("/me?fields=id,name", { token });
  const pages: StoredPage[] = [];
  let after: string | undefined;
  do {
    const r = await graph<{ data: StoredPage[]; paging?: { next?: string; cursors?: { after?: string } } }>(
      "/me/accounts?fields=id,name,access_token&limit=100" + (after ? `&after=${encodeURIComponent(after)}` : ""),
      { token }
    );
    for (const p of r.data) if (p.access_token) pages.push({ id: p.id, name: p.name, access_token: p.access_token });
    after = r.paging?.next ? r.paging.cursors?.after : undefined;
  } while (after);
  if (!pages.length) {
    throw new FacebookError("No Page found. Select at least one Page in the Facebook window, with an account that manages it.");
  }
  const account: FacebookAccount = { user_name: me.name, connected_at: new Date().toISOString(), pages };
  await saveAccount(account);
  return account;
}
