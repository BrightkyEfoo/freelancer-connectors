import { escapeHtml as e } from "./security.js";

const LOGO = `<svg viewBox="0 0 512 512" width="40" height="40" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#2F5BFF"/><g transform="translate(-36 14)"><g fill="none" stroke="#fff" stroke-width="56" stroke-linecap="round"><line x1="196" y1="120" x2="196" y2="304"/><path d="M356.1 354.5 A88 88 0 1 1 356.1 253.5"/></g><circle cx="396" cy="304" r="24" fill="#FFB020"/></g></svg>`;

const CSS = `
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#F4F6FB;color:#0E1330}
main{max-width:560px;margin:48px auto;padding:0 20px}
header{display:flex;align-items:center;gap:12px;margin-bottom:24px}header b{font-size:18px}
.card{background:#fff;border-radius:16px;padding:24px;box-shadow:0 1px 3px rgba(14,19,48,.08);margin-bottom:16px}
h1{font-size:22px;margin:0 0 12px}h2{font-size:17px;margin:0 0 8px}
label{display:block;font-weight:600;margin:12px 0 4px}
input{width:100%;padding:10px 12px;border:1px solid #CBD2E1;border-radius:10px;font:inherit}
button,.btn{display:inline-block;margin-top:16px;padding:10px 18px;border:0;border-radius:10px;background:#2F5BFF;color:#fff;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
button.secondary,.btn.secondary{background:#E7ECFA;color:#0E1330}button.danger{background:#C62828}
.row{display:flex;gap:8px;flex-wrap:wrap}.muted{color:#5B6480;font-size:14px}
.ok{color:#1B7F3B;font-weight:600}.warn{color:#B26A00;font-weight:600}.bad{color:#C62828;font-weight:600}
.err{background:#FDECEC;color:#8E1B1B;padding:10px 12px;border-radius:10px}
code{background:#EEF1F8;padding:2px 6px;border-radius:6px}
.qr svg{width:260px;height:260px}table{width:100%;border-collapse:collapse;font-size:14px}td{padding:6px 0;border-bottom:1px solid #EEF1F8}
`;

export function layout(title: string, body: string, opts: { refresh?: number } = {}): string {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ""}
<title>${e(title)} · Brightky Connectors</title><style>${CSS}</style></head>
<body><main><header>${LOGO}<b>Brightky Connectors</b></header>${body}</main></body></html>`;
}

export function loginPage(o: { next: string; error?: string }): string {
  return layout(
    "Connexion",
    `<div class="card"><h1>Connexion</h1>
${o.error ? `<p class="err">${e(o.error)}</p>` : ""}
<form method="post" action="/login" autocomplete="on">
<input type="hidden" name="next" value="${e(o.next)}">
<label for="u">Utilisateur</label><input id="u" name="username" autocomplete="username" required autofocus>
<label for="p">Mot de passe</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<label for="t">Code à 6 chiffres (application d'authentification)</label><input id="t" name="totp" inputmode="numeric" pattern="[0-9 ]{6,7}" autocomplete="one-time-code" required>
<button type="submit">Se connecter</button></form></div>`
  );
}

export function consentPage(o: { reqId: string; csrf: string; clientName: string; redirectHost: string }): string {
  return layout(
    "Autoriser l'accès",
    `<div class="card"><h1>Autoriser l'accès à tes connecteurs ?</h1>
<p><b>${e(o.clientName)}</b> demande l'accès à LinkedIn, Facebook et WhatsApp via ce serveur.</p>
<p class="muted">Retour vers : <code>${e(o.redirectHost)}</code>. N'accepte que si tu viens de lancer la connexion depuis Claude.</p>
<form method="post" action="/consent" class="row">
<input type="hidden" name="req" value="${e(o.reqId)}"><input type="hidden" name="csrf" value="${e(o.csrf)}">
<button name="action" value="approve">Autoriser</button>
<button name="action" value="deny" class="secondary">Refuser</button></form></div>`
  );
}

export function messagePage(title: string, text: string, link?: { href: string; label: string }): string {
  return layout(
    title,
    `<div class="card"><h1>${e(title)}</h1><p>${e(text)}</p>${link ? `<a class="btn" href="${e(link.href)}">${e(link.label)}</a>` : ""}</div>`
  );
}

export interface AdminView {
  csrf: string;
  flash?: string;
  linkedin: { configured: boolean; name?: string; days?: number };
  facebook: { configured: boolean; pages?: string[] };
  whatsapp: { enabled: boolean; state?: string; me?: string; error?: string; startedAt?: string; revision?: string };
  sessions: { family: string; client_name: string | null; created_at: number; expires_at: number }[];
}

const fmt = (ms: number) => new Date(ms).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

export function adminPage(v: AdminView): string {
  const fb = !v.facebook.configured
    ? `<p class="muted">Désactivé : FACEBOOK_APP_ID / FACEBOOK_APP_SECRET manquants dans .env.</p>`
    : !v.facebook.pages?.length
      ? `<p class="warn">Pas connecté.</p><a class="btn" href="/admin/facebook/connect">Connecter Facebook</a>`
      : `<p><span class="ok">Connecté</span> · ${e(v.facebook.pages.join(", "))}</p><a class="btn secondary" href="/admin/facebook/connect">Reconnecter Facebook</a>`;
  const li = !v.linkedin.configured
    ? `<p class="bad">LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET manquants dans .env.</p>`
    : v.linkedin.days === undefined
      ? `<p class="warn">Pas connecté.</p><a class="btn" href="/admin/linkedin/connect">Connecter LinkedIn</a>`
      : `<p>${v.linkedin.days < 0 ? `<span class="bad">Token expiré</span>` : v.linkedin.days < 7 ? `<span class="warn">Expire dans ${v.linkedin.days} j</span>` : `<span class="ok">Connecté</span>, expire dans ${v.linkedin.days} j`}
 · ${e(v.linkedin.name ?? "")}</p><a class="btn secondary" href="/admin/linkedin/connect">Reconnecter LinkedIn</a>`;
  const wa = !v.whatsapp.enabled
    ? `<p class="bad">BRIDGE_TOKEN manquant dans .env.</p>`
    : v.whatsapp.error
      ? `<p class="bad">Bridge injoignable : ${e(v.whatsapp.error)}</p>`
      : `<p>${v.whatsapp.state === "connected" ? `<span class="ok">Connecté</span> ${e(v.whatsapp.me ?? "")}` : `<span class="warn">${e(whatsappState(v.whatsapp.state))}</span>`}</p>
${v.whatsapp.startedAt ? `<p class="muted">Dernier redémarrage du bridge : ${fmt(Date.parse(v.whatsapp.startedAt))}${v.whatsapp.revision ? ` (version ${e(v.whatsapp.revision)})` : ""}</p>` : ""}
<a class="btn secondary" href="/admin/whatsapp">${v.whatsapp.state === "connected" ? "Détails" : "Lier WhatsApp (QR ou code)"}</a>`;
  const rows = v.sessions.length
    ? `<table>${v.sessions.map((s) => `<tr><td>${e(s.client_name ?? "Client MCP")}</td><td class="muted">depuis ${fmt(s.created_at)}</td></tr>`).join("")}</table>`
    : `<p class="muted">Aucune app connectée.</p>`;
  return layout(
    "Administration",
    `${v.flash ? `<p class="card ok">${e(v.flash)}</p>` : ""}
<div class="card"><h2>LinkedIn</h2>${li}</div>
<div class="card"><h2>Facebook</h2>${fb}</div>
<div class="card"><h2>WhatsApp</h2>${wa}</div>
<div class="card"><h2>Apps connectées (Claude)</h2>${rows}
<form method="post" action="/admin/revoke"><input type="hidden" name="csrf" value="${e(v.csrf)}">
<button class="danger" ${v.sessions.length ? "" : "disabled"}>Tout déconnecter</button></form></div>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${e(v.csrf)}"><button class="secondary">Se déconnecter</button></form>`
  );
}

const WA_STATES: Record<string, string> = {
  starting: "démarrage",
  waiting_for_qr: "en attente du scan du QR",
  connected: "connecté",
  reconnecting: "reconnexion en cours",
  logged_out: "déconnecté par WhatsApp, il faut relier le téléphone avec un nouveau QR",
  replaced: "la même session est utilisée ailleurs (un autre bridge tourne, par exemple sur ton Mac). Arrête-le avant de reconnecter",
  forbidden: "WhatsApp refuse ce compte. Vérifie d'abord sur ton téléphone qu'il n'est pas restreint",
  qr_expired: "QR expiré, demandes-en un nouveau",
};
export const whatsappState = (s?: string) => WA_STATES[s ?? ""] ?? s ?? "inconnu";

export function whatsappPage(o: { csrf: string; state: string; me?: string; lastError?: string; qrSvg?: string; pairCode?: string; error?: string }): string {
  const linked = o.state === "connected";
  return layout(
    "WhatsApp",
    `<div class="card"><h1>WhatsApp</h1>
${o.error ? `<p class="err">${e(o.error)}</p>` : ""}
${linked ? `<p class="ok">Connecté ${e(o.me ?? "")}</p>` : `<p>État : <b>${e(whatsappState(o.state))}</b>.</p>${o.lastError ? `<p class="muted">Dernière erreur : ${e(o.lastError)}</p>` : ""}<p class="muted">La page se rafraîchit toute seule.</p>`}
${!linked && o.qrSvg ? `<p>Sur ton téléphone : WhatsApp › Réglages › Appareils connectés › Connecter un appareil, puis scanne :</p><div class="qr">${o.qrSvg}</div>` : ""}
${o.pairCode ? `<p>Code de liaison : <code style="font-size:22px">${e(o.pairCode)}</code><br><span class="muted">WhatsApp › Appareils connectés › Connecter avec le numéro de téléphone.</span></p>` : ""}
${!linked && !o.qrSvg && !["injoignable", "starting"].includes(o.state) ? `<form method="post" action="/admin/whatsapp/relink"><input type="hidden" name="csrf" value="${e(o.csrf)}"><button>Relier avec un nouveau QR</button><p class="muted">Tes messages déjà enregistrés sont gardés.</p></form>
<form method="post" action="/admin/whatsapp/reconnect"><input type="hidden" name="csrf" value="${e(o.csrf)}"><button class="secondary">Réessayer avec la session actuelle</button></form>` : ""}
${!linked && o.qrSvg ? `<form method="post" action="/admin/whatsapp/pair"><input type="hidden" name="csrf" value="${e(o.csrf)}">
<label for="ph">Ou recevoir un code de liaison pour le numéro (avec indicatif, ex. 237…)</label><input id="ph" name="phone" inputmode="tel" required>
<button class="secondary">Obtenir un code</button></form>` : ""}
<a class="btn secondary" href="/admin">Retour</a></div>`,
    { refresh: linked || o.pairCode ? undefined : 5 }
  );
}

/** Public page: the privacy policy and data deletion instructions Meta requires for the app. */
export function privacyPage(contact: string | null): string {
  const who = contact ? `<code>${e(contact)}</code>` : "l'administrateur de ce serveur";
  return layout(
    "Confidentialité",
    `<div class="card"><h1>Politique de confidentialité</h1>
<p>Brightky Connectors est un outil privé. Seul son administrateur peut s'y connecter, pour publier sur ses propres comptes.</p>
<h2>Données conservées</h2>
<p>Pour Facebook : le nom de l'administrateur, le nom et l'identifiant de ses Pages, et les jetons d'accès qui permettent d'y publier. Ces données restent sur ce serveur. Elles ne sont ni vendues ni utilisées pour de la publicité.</p>
<p>Le contenu des Pages demandé par l'administrateur est transmis à l'assistant IA qu'il a connecté à cet outil.</p>
<h2 id="suppression">Supprimer ses données</h2>
<p>Retire l'application dans Facebook, « Paramètres » puis « Applications et sites web » : les accès sont aussitôt révoqués. Pour effacer aussi les données enregistrées ici, contacte ${who}.</p></div>`
  );
}
