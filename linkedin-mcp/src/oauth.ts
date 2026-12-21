import { fetchUserInfo } from "./linkedin.js";
import { saveToken, type StoredToken } from "./store.js";

export const LINKEDIN_SCOPES = ["openid", "profile", "email", "w_member_social"];

export function linkedInAuthUrl(clientId: string, redirectUri: string, state: string): string {
  return (
    "https://www.linkedin.com/oauth/v2/authorization?" +
    new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state, scope: LINKEDIN_SCOPES.join(" ") })
  );
}

/** Exchanges an authorization code, looks up the member, and stores the token. */
export async function exchangeLinkedInCode(opts: {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
}): Promise<{ token: StoredToken; file: string }> {
  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`LinkedIn token exchange failed: ${await res.text()}`);
  const tok = (await res.json()) as { access_token: string; expires_in: number; scope?: string };
  const me = await fetchUserInfo(tok.access_token);
  const token: StoredToken = {
    access_token: tok.access_token,
    expires_at: Date.now() + tok.expires_in * 1000,
    scope: tok.scope ?? LINKEDIN_SCOPES.join(" "),
    person_urn: `urn:li:person:${me.sub}`,
    name: me.name,
    email: me.email,
  };
  const file = await saveToken(token);
  return { token, file };
}
