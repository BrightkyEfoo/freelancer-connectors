# Déploiement des connecteurs sur le VPS : plan complet

> **Objectif** : faire tourner les connecteurs LinkedIn et WhatsApp sur le VPS, derrière **un seul serveur MCP distant** en HTTPS, protégé par OAuth. On l'ajoute une fois comme *connecteur personnalisé* sur claude.ai, et il devient disponible partout : Claude web, Desktop, mobile, Claude Code et projets.
>
> **Repo** : https://github.com/BrightkyEfoo/freelancer-connectors
> **Pour** : l'agent qui gère le VPS (phase B) et le développeur du repo (phase A).
> **Utilisateur unique** : Brightman. Le serveur n'est pas multi-tenant.

---

## 0. Résumé en 10 lignes

1. **Phase A, code (livrée)** : le package `gateway/` est un serveur MCP HTTP (Streamable HTTP) qui expose les outils LinkedIn et WhatsApp et embarque son propre serveur OAuth 2.1 (DCR + PKCE S256), avec une page de connexion protégée par mot de passe et TOTP, pour un seul utilisateur.
2. Le bridge WhatsApp tourne dans son propre conteneur. Il n'est **jamais** exposé sur Internet, seulement sur le réseau Docker interne.
3. **Phase B, VPS** : DNS `mcp.<domaine>` vers le VPS, `git clone` dans `/opt/freelancer-connectors`, `.env`, puis `docker compose up -d`, avec le reverse proxy existant en HTTPS.
4. **Migration sans tout reconnecter** : on copie depuis le Mac le token LinkedIn et la session WhatsApp (`auth.db` + `messages.db`). On coupe le bridge du Mac **avant** de démarrer celui du VPS.
5. LinkedIn : ajouter l'URL de callback du VPS dans l'app développeur LinkedIn.
6. claude.ai : Réglages > Connecteurs > Ajouter un connecteur personnalisé, avec l'URL `https://mcp.<domaine>/mcp`.
7. Retirer les MCP locaux du Mac (`claude mcp remove linkedin`, `claude mcp remove whatsapp`, `pm2 delete whatsapp-bridge`).
8. Médias : depuis le téléphone, les fichiers ne sont pas sur le serveur. Les outils acceptent donc des URL (`media_urls`) en plus des chemins.
9. Sauvegarde quotidienne de `/opt/freelancer-connectors/data`.
10. Vérifications de bout en bout (section 7).

---

## 1. Architecture cible

```
                         Internet (HTTPS 443 uniquement)
Claude (web/mobile/desktop/Code) ──► Reverse proxy existant (Caddy/Traefik/Nginx) ── TLS
                                         │  https://mcp.<domaine>
                                         ▼
                              ┌──────────────────────────┐
                              │ gateway  (Node 22)       │  port interne 8080
                              │  /mcp            MCP HTTP│
                              │  /.well-known/*  OAuth   │
                              │  /authorize /token       │
                              │  /register (DCR)         │
                              │  /login  (mdp + TOTP)    │
                              │  /admin/*  (LinkedIn, QR)│
                              └─────────┬────────────────┘
                                        │ HTTP interne + volume partagé (SQLite WAL)
                              ┌─────────▼────────────────┐
                              │ whatsapp-bridge (Node 22)│  port 8766, réseau interne seulement
                              │  Baileys (WhatsApp Web)  │──► serveurs WhatsApp (sortant)
                              └──────────────────────────┘
Volume : /opt/freelancer-connectors/data
   ├── oauth/       clients DCR, codes, tokens (SQLite)
   ├── linkedin-token.json, linkedin-drafts.json
   ├── whatsapp/    auth.db (session), messages.db, media/
   └── tmp/         fichiers téléchargés via media_urls (purgés)
```

**Pourquoi un serveur OAuth intégré ?** Les connecteurs personnalisés de Claude acceptent soit aucune authentification (impensable ici : n'importe qui avec l'URL pourrait publier sur LinkedIn ou envoyer des WhatsApp), soit OAuth 2.0 avec Dynamic Client Registration ou Client ID Metadata Document. Les en-têtes statiques sont en bêta et réservés à certaines organisations. Réf. : https://claude.com/docs/connectors/building/authentication

---

## 2. Phase A : code (livré)

> Livré sur la branche `feat/remote-gateway` (tag `v1.0.0` une fois fusionnée dans `main`). Le VPS ne fait que déployer.

### 2.1 Arborescence

```
freelancer-connectors/
├── package.json            workspaces npm : linkedin-mcp, whatsapp-mcp, gateway
├── Dockerfile              une seule image pour les 2 services
├── docker-compose.yml      gateway + whatsapp-bridge
├── .env.example
├── linkedin-mcp/           mode local (stdio) inchangé + src/tools.ts et src/oauth.ts réutilisés par le gateway
├── whatsapp-mcp/           mode local inchangé + src/tools.ts réutilisé ; bridge.ts prêt pour Docker
└── gateway/
    └── src/
        ├── main.ts           point d'entrée
        ├── server.ts         routes HTTP : /mcp, OAuth, /login, /consent, /admin, /files, /healthz
        ├── config.ts         lecture et validation de .env
        ├── security.ts       scrypt, TOTP (RFC 6238), cookies signés, limiteur
        ├── oauth/provider.ts serveur OAuth 2.1 mono-utilisateur
        ├── oauth/store.ts    SQLite (clients, codes, tokens hashés)
        ├── media.ts          téléchargement des media_urls, protégé contre le SSRF
        ├── pages.ts          pages HTML (login, consentement, admin, QR WhatsApp)
        ├── cli.ts            hash-password, totp-secret, secret
        └── gateway.test.ts   tests (npm test -w gateway)
```

### 2.2 Serveur MCP HTTP
- `POST /mcp`, transport Streamable HTTP **sans état** : chaque requête crée un serveur MCP, enregistre les outils `linkedin_*` et `whatsapp_*`, répond, puis se ferme. Un redémarrage du gateway ne casse donc aucune session Claude. `GET` et `DELETE /mcp` répondent 405.
- Exige `Authorization: Bearer <token>`. Sans token : 401 avec `WWW-Authenticate: Bearer resource_metadata="https://mcp.<domaine>/.well-known/oauth-protected-resource/mcp"`.
- Sur le serveur, les chemins de fichiers locaux (`media_paths`, `media_path`) sont **refusés** : on passe des liens https (`media_urls` pour LinkedIn, `media_url` pour WhatsApp). Ainsi personne ne peut faire publier un fichier du serveur.

### 2.3 Serveur OAuth 2.1 intégré (un seul utilisateur)
- Métadonnées : `/.well-known/oauth-protected-resource/mcp` (alias à la racine) avec `resource` = `PUBLIC_URL/mcp`, et `/.well-known/oauth-authorization-server`.
- `/register` (DCR) n'accepte que les redirections `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, et `http://localhost|127.0.0.1:<port>/…` (Claude Code / Desktop). Autres URL possibles via `ALLOWED_REDIRECT_URIS`. Limite : 20 enregistrements par heure et par IP, 200 clients maximum.
- `/authorize` (PKCE S256 obligatoire) envoie le navigateur sur `/consent`. Si Brightman n'est pas connecté : `/login` (utilisateur + mot de passe + code TOTP), puis bouton **Autoriser**.
- `/token` : codes à usage unique valables 5 min, access token 1 h, refresh token 30 jours avec **rotation** (l'ancien est invalidé, `invalid_grant` s'il est réutilisé). Tokens stockés uniquement sous forme de hash SHA-256 dans `data/oauth/oauth.db`.
- `/revoke` disponible ; `/admin` > « Tout déconnecter » invalide tous les tokens.
- Mot de passe hashé en **scrypt** (`node:crypto`, aucune dépendance native). Le hash ne contient pas de `$`, il passe donc tel quel dans `.env`. Login limité à 5 échecs par 15 min et par IP (30 au total), un code TOTP ne peut pas être rejoué.

### 2.4 Pages d'administration (derrière le login)
- `/admin` : état LinkedIn (nom, jours restants), état WhatsApp, apps connectées, « Tout déconnecter », déconnexion. Session : cookie signé `HttpOnly; Secure; SameSite=Lax`, 12 h, formulaires protégés par jeton CSRF.
- `/admin/linkedin/connect` puis `/admin/linkedin/callback` : renouvelle le token LinkedIn (60 jours) en un clic. Le token est écrit dans `data/linkedin-token.json`.
- `/admin/whatsapp` : QR à scanner (rafraîchi toutes les 5 s) ou code de liaison par numéro.
- `/files/<id>?exp&sig` : liens signés valables 15 min pour télécharger un média WhatsApp reçu, limités à `data/whatsapp/media/`.

### 2.5 Bridge WhatsApp
- `BRIDGE_HOST=0.0.0.0` dans Docker (127.0.0.1 par défaut en local), token partagé `BRIDGE_TOKEN`, aucun port publié.
- Nouvelles routes internes `GET /qr` et `POST /pair`. Arrêt propre sur SIGTERM (session et bases fermées).
- Garde-fous inchangés : 6 s entre deux envois, indicateur « en train d'écrire », 40 messages par jour, verrou sur les nouveaux contacts.

### 2.6 Image Docker
Un seul `Dockerfile` à la racine (`node:22-bookworm-slim`, build multi-étapes, utilisateur `node` uid 1000, healthcheck sur `/healthz`). Le gateway est la commande par défaut ; le bridge lance `whatsapp-mcp/dist/bridge.js`. Le bridge ne reçoit que ses variables (pas les secrets admin ni LinkedIn).

### 2.7 Tests
`npm test -w gateway` : 8 tests, dont un parcours complet (découverte, DCR, login + TOTP, consentement avec CSRF, échange PKCE, code à usage unique, `initialize` et `tools/list` MCP, rotation du refresh token, révocation), le SSRF, les liens signés et la limite de login. L'image et le compose ont été testés : les deux conteneurs démarrent et le gateway joint le bridge.

---

## 3. Phase B : préparation du VPS

| Élément | Valeur / action |
|---|---|
| OS | n'importe quel Linux avec Docker Engine 24+ et le plugin Compose v2 |
| DNS | enregistrement **A** (et AAAA si IPv6) `mcp.<domaine>` vers l'IP du VPS |
| Pare-feu | entrants **22** (SSH, idéalement restreint) et **80/443** seulement. Le port 8080 n'est lié qu'à 127.0.0.1, le 8766 n'est jamais publié. |
| Sortant | 443 vers WhatsApp (`*.whatsapp.net`, `web.whatsapp.com`), LinkedIn (`api.linkedin.com`, `www.linkedin.com`) et les URL de médias |
| Heure | NTP actif : le TOTP et les tokens en dépendent |
| Dossier | `/opt/freelancer-connectors` (propriétaire : l'utilisateur de déploiement), `data/` en **1000:1000**, `chmod 700` |

### Fichiers sur la machine

```
/opt/freelancer-connectors/            ← git clone du repo (tag v1.0.0, ou branche feat/remote-gateway avant la fusion)
├── docker-compose.yml                 (du repo)
├── docker-compose.override.yml        (optionnel, spécifique au VPS : réseau proxy, labels Traefik…)
├── .env                               (secrets, chmod 600, JAMAIS commité)
└── data/                              (chmod 700, uid 1000)
    ├── oauth/oauth.db
    ├── linkedin-token.json            (copié depuis le Mac)
    ├── linkedin-drafts.json           (copié depuis le Mac, si présent)
    ├── whatsapp/auth.db               (copié depuis le Mac)
    ├── whatsapp/messages.db           (copié depuis le Mac)
    ├── whatsapp/media/
    └── tmp/
/etc/caddy/Caddyfile  ou  /etc/nginx/sites-available/mcp.<domaine>   (selon le reverse proxy en place)
/etc/cron.d/freelancer-connectors-backup                              (sauvegarde, section 6)
```

---

## 4. Phase B : procédure de déploiement, pas à pas

### 4.1 Récupérer le code
```bash
sudo mkdir -p /opt/freelancer-connectors && sudo chown $USER: /opt/freelancer-connectors
git clone https://github.com/BrightkyEfoo/freelancer-connectors /opt/freelancer-connectors
cd /opt/freelancer-connectors && git checkout v1.0.0   # avant la fusion : git checkout feat/remote-gateway
mkdir -p data/{oauth,whatsapp,tmp} && sudo chown -R 1000:1000 data && chmod 700 data
```

### 4.2 Créer `.env`
```bash
cp .env.example .env && chmod 600 .env
# Remplir PUBLIC_URL, LINKEDIN_CLIENT_ID/SECRET (dans ~/Desktop/warap/freelancer-connectors/linkedin-mcp/.env sur le Mac)
openssl rand -hex 32   # → SESSION_SECRET   (à remplir AVANT les commandes docker compose ci-dessous)
openssl rand -hex 32   # → BRIDGE_TOKEN     (idem : le compose refuse de démarrer sans lui)
docker compose build
docker compose run --rm --no-deps gateway node gateway/dist/cli.js hash-password   # → ADMIN_PASSWORD_HASH (saisie masquée)
docker compose run --rm --no-deps gateway node gateway/dist/cli.js totp-secret     # → ADMIN_TOTP_SECRET + QR à scanner avec l'appli d'authentification de Brightman
```

### 4.3 Reverse proxy (adapter à l'existant)

**Caddy** :
```caddy
mcp.<domaine> {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1          # ne pas bufferiser le streaming MCP (SSE)
    }
}
```
**Nginx** :
```nginx
server {
    server_name mcp.<domaine>;
    listen 443 ssl http2;   # certificats via certbot
    client_max_body_size 50m;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;            # streaming MCP
        proxy_read_timeout 3600s;
    }
}
```
**Traefik** : labels sur le service `gateway`, entrypoint `websecure`, certresolver existant, port de service 8080. Penser à désactiver le buffering.

> Le gateway fait confiance à `X-Forwarded-For` venant d'adresses privées (`TRUST_PROXY`, par défaut `loopback, linklocal, uniquelocal`, ce qui couvre Nginx/Caddy sur l'hôte et Traefik en conteneur). Toutes ses URL viennent de `PUBLIC_URL`, jamais de l'en-tête Host.
> Pas de WAF ni de géoblocage qui bloquerait les IP d'Anthropic `160.79.104.0/21` sur `/mcp`, `/.well-known/*`, `/register` et `/token`.

### 4.4 Migrer les données depuis le Mac (évite de tout reconnecter)

**Ordre impératif : arrêter le bridge du Mac AVANT de démarrer celui du VPS.** Deux bridges sur la même session se déconnectent l'un l'autre (code 440).

Sur le **Mac** de Brightman :
```bash
pm2 stop whatsapp-bridge && pm2 delete whatsapp-bridge && pm2 save
cd ~/.config/freelancer-connectors
tar czf ~/fc-data.tgz linkedin-token.json linkedin-drafts.json whatsapp/auth.db whatsapp/messages.db 2>/dev/null
scp ~/fc-data.tgz <user>@<vps>:/tmp/
```
Sur le **VPS** :
```bash
cd /opt/freelancer-connectors/data
tar xzf /tmp/fc-data.tgz
sudo chown -R 1000:1000 . && rm /tmp/fc-data.tgz
```
> Le token LinkedIn n'est pas lié à une IP, il marche tel quel. La session WhatsApp (`auth.db`) aussi, mais WhatsApp verra l'appareil lié se reconnecter depuis une IP de datacenter. C'est généralement accepté, avec un risque de ban un peu plus élevé. Si WhatsApp déconnecte la session, on la relie avec le QR de `/admin/whatsapp`.
> Supprimer ensuite `~/fc-data.tgz` sur le Mac.

### 4.5 LinkedIn : nouvelle URL de callback
Sur https://www.linkedin.com/developers/apps > l'app « Brightky Connectors » > **Auth** > *Authorized redirect URLs*, ajouter :
`https://mcp.<domaine>/admin/linkedin/callback`
Garder `http://localhost:8765/callback` comme secours en local.

### 4.6 Démarrer
```bash
cd /opt/freelancer-connectors
docker compose up -d
docker compose ps
docker compose logs -f whatsapp-bridge   # attendre « Connected as … » (sinon lier via https://mcp.<domaine>/admin/whatsapp)
curl -s https://mcp.<domaine>/healthz                                  # → 200 {"ok":true}
curl -si https://mcp.<domaine>/mcp | head -5                           # → 401 + WWW-Authenticate: Bearer resource_metadata=…
curl -s https://mcp.<domaine>/.well-known/oauth-protected-resource      # → resource == https://mcp.<domaine>/mcp
curl -s https://mcp.<domaine>/.well-known/oauth-authorization-server    # → registration_endpoint, S256
```

### 4.7 Ajouter le connecteur dans Claude
1. Sur **claude.ai** : Réglages > Connecteurs > **Ajouter un connecteur personnalisé**. Nom : `Brightky Connectors`. URL : `https://mcp.<domaine>/mcp`. Laisser les champs OAuth avancés vides (DCR automatique).
2. **Se connecter**, ce qui ouvre la page de login du VPS (mot de passe + code TOTP), puis cliquer sur **Autoriser**.
3. Le connecteur apparaît alors sur claude.ai, Desktop et mobile (même compte).
4. **Claude Code** : les connecteurs claude.ai sont disponibles quand on est connecté avec le même compte. Sinon :
   `claude mcp add --transport http -s user brightky https://mcp.<domaine>/mcp`, puis `/mcp` dans Claude Code pour se connecter.

### 4.8 Nettoyer le Mac
```bash
claude mcp remove -s user linkedin ; claude mcp remove -s user whatsapp
# (le bridge pm2 a déjà été supprimé en 4.4)
```
On garde le dossier `~/Desktop/warap/freelancer-connectors` comme mode de secours local.

---

## 5. Exploitation

| Tâche | Commande / procédure |
|---|---|
| Mettre à jour | `cd /opt/freelancer-connectors && git fetch --tags && git checkout vX.Y.Z && docker compose build && docker compose up -d` |
| Logs | `docker compose logs -f gateway` / `docker compose logs -f whatsapp-bridge` |
| Redémarrer | `docker compose restart gateway` (le bridge seulement si nécessaire : chaque reconnexion est visible côté WhatsApp) |
| Token LinkedIn expiré (60 jours, prochain vers le **18/02/2027**) | ouvrir `https://mcp.<domaine>/admin` > « Reconnecter LinkedIn » |
| WhatsApp déconnecté (`logged_out`) | `docker compose stop whatsapp-bridge && rm data/whatsapp/auth.db && docker compose up -d whatsapp-bridge`, puis scanner le QR sur `/admin/whatsapp` |
| Révoquer l'accès de Claude | `/admin` > « Tout déconnecter », puis se reconnecter depuis claude.ai |
| Changer le mot de passe | `docker compose run --rm --no-deps gateway node gateway/dist/cli.js hash-password`, remplacer `ADMIN_PASSWORD_HASH` dans `.env`, puis `docker compose up -d gateway` |

---

## 6. Sécurité et sauvegardes

- **Secrets** : uniquement dans `.env` (chmod 600) et `data/` (chmod 700). Rien dans le repo ni dans les logs : le gateway ne journalise jamais de token, et ne stocke que leurs hash.
- **Surface exposée** : seulement `https://mcp.<domaine>`. `/admin`, `/login` et `/files` sont protégés (session admin ou lien signé). Le bridge n'a aucun port publié.
- **Garde-fous WhatsApp actifs côté serveur** : rythme, plafond quotidien, verrou nouveaux contacts. Ils ne dépendent pas de Claude.
- **Rate limiting** sur `/login` (5 échecs par 15 min et par IP, 30 au total), `/register` (20 par heure et par IP) et `/token`.
- **Fichiers** : le serveur refuse les chemins locaux ; les liens `media_urls` ne peuvent viser que des adresses publiques en https (protection SSRF), 300 Mo maximum, purgés après usage.
- **En-têtes** : HSTS (au niveau du reverse proxy), `X-Content-Type-Options`, CSP stricte sur les pages admin.
- **Sauvegarde** quotidienne, chiffrée et hors du VPS si possible :
  ```cron
  # /etc/cron.d/freelancer-connectors-backup
  30 3 * * * root cd /opt/freelancer-connectors && sqlite3 data/whatsapp/messages.db ".backup data/whatsapp/messages.bak" && tar czf /var/backups/fc-$(date +\%F).tgz data .env && find /var/backups -name 'fc-*.tgz' -mtime +14 -delete
  ```
  (`auth.db` contient la session WhatsApp : la sauvegarde doit rester privée.)

---

## 7. Vérifications de bout en bout (recette)

À faire depuis le **téléphone** (app Claude) après l'étape 4.7 :

1. « Qui est connecté sur LinkedIn ? » doit renvoyer le nom de Brightman et les jours restants.
2. « Publie en CONNECTIONS : test depuis mon téléphone », vérifier le post, puis « supprime-le ».
3. « Publie ce post avec l'image https://…/visuel.png » (test `media_urls`), puis supprimer.
4. « Résume mes WhatsApp non lus » : les données doivent être cohérentes avec le téléphone.
5. « Ouvre la dernière photo reçue de X » : Claude voit l'image.
6. « Envoie “test” à <contact connu> » : Claude demande confirmation, l'envoi a lieu avec environ 6 s de délai et l'indicateur « en train d'écrire ».
7. « Envoie “test” à +237XXXXXXXXX » (numéro jamais contacté) : refus avec le message du verrou.
8. Depuis **Claude Code** sur le Mac : `/mcp` affiche `brightky` connecté, et `linkedin_whoami` fonctionne.
9. `docker compose restart gateway` : Claude continue de marcher sans se reconnecter (les tokens sont persistés).
10. Révoquer les tokens dans `/admin` : Claude redemande la connexion.

---

## 8. Retour arrière

Si quelque chose ne va pas :
1. `docker compose stop whatsapp-bridge` sur le VPS (**d'abord**).
2. Sur le Mac : `pm2 start ~/Desktop/warap/freelancer-connectors/whatsapp-mcp/dist/bridge.js --name whatsapp-bridge --node-args="--no-warnings" && pm2 save`
3. `claude mcp add -s user linkedin -- "$(which node)" …/linkedin-mcp/dist/index.js` et pareil pour `whatsapp` (voir les README).
4. Retirer le connecteur personnalisé sur claude.ai.

Les messages WhatsApp reçus pendant que le VPS tournait restent dans `data/whatsapp/messages.db` sur le VPS. Pour les récupérer, il suffit de recopier ce fichier sur le Mac.

---

## 9. Répartition et ordre de travail

| # | Qui | Quoi | Dépend de |
|---|---|---|---|
| A1 ✓ | Dev (Claude, dans ce repo) | `gateway/` : MCP HTTP + OAuth + login + admin | |
| A2 ✓ | Dev | Ajustements du bridge, `media_urls` | |
| A3 ✓ | Dev | Dockerfile, compose, `.env.example`, tests (tag `v1.0.0` à la fusion) | A1, A2 |
| B1 | Agent VPS | DNS, pare-feu, dossier, reverse proxy (3, 4.1–4.3) | peut démarrer tout de suite |
| B2 | Brightman + agent VPS | Migration des données Mac → VPS (4.4), callback LinkedIn (4.5) | A3, B1 |
| B3 | Agent VPS | `docker compose up`, contrôles curl (4.6) | B2 |
| B4 | Brightman | Connecteur claude.ai, recette téléphone (4.7, 7), nettoyage du Mac (4.8) | B3 |
