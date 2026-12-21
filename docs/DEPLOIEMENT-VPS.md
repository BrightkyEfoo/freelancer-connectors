# Déploiement des connecteurs sur le VPS : plan complet

> **Objectif** : faire tourner les connecteurs LinkedIn et WhatsApp sur le VPS, derrière **un seul serveur MCP distant** en HTTPS, protégé par OAuth. On l'ajoute une fois comme *connecteur personnalisé* sur claude.ai, et il devient disponible partout : Claude web, Desktop, mobile, Claude Code et projets.
>
> **Repo** : https://github.com/BrightkyEfoo/freelancer-connectors
> **Pour** : l'agent qui gère le VPS (phase B) et le développeur du repo (phase A).
> **Utilisateur unique** : Brightman. Le serveur n'est pas multi-tenant.

---

## 0. Résumé en 10 lignes

1. **Phase A, code** : ajouter au repo un package `gateway/`, un serveur MCP HTTP (Streamable HTTP) qui expose les outils LinkedIn et WhatsApp et embarque son propre serveur OAuth 2.1 (DCR + PKCE S256), avec une page de connexion protégée par mot de passe et TOTP, pour un seul utilisateur.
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
   ├── linkedin/    linkedin-token.json, linkedin-drafts.json
   ├── whatsapp/    auth.db (session), messages.db, media/
   └── tmp/         fichiers téléchargés via media_urls (purgés)
```

**Pourquoi un serveur OAuth intégré ?** Les connecteurs personnalisés de Claude acceptent soit aucune authentification (impensable ici : n'importe qui avec l'URL pourrait publier sur LinkedIn ou envoyer des WhatsApp), soit OAuth 2.0 avec Dynamic Client Registration ou Client ID Metadata Document. Les en-têtes statiques sont en bêta et réservés à certaines organisations. Réf. : https://claude.com/docs/connectors/building/authentication

---

## 2. Phase A : modifications du code (repo)

> À faire dans le repo, puis taguer `v1.0.0`. Le VPS ne fait que déployer ce tag.

### 2.1 Nouvelle arborescence

```
freelancer-connectors/
├── linkedin-mcp/            (inchangé, garde le mode local stdio)
├── whatsapp-mcp/            (inchangé + Dockerfile du bridge)
│   └── Dockerfile           NOUVEAU
├── gateway/                 NOUVEAU : serveur MCP distant
│   ├── package.json
│   ├── tsconfig.json
│   ├── Dockerfile
│   └── src/
│       ├── server.ts        Express : routes MCP, OAuth, login, admin
│       ├── oauth/
│       │   ├── provider.ts  implémente OAuthServerProvider (SDK MCP)
│       │   ├── store.ts     SQLite : clients, codes, access/refresh tokens
│       │   └── login.ts     page de connexion mdp + TOTP, consentement
│       ├── tools/
│       │   ├── linkedin.ts  enregistre les outils linkedin_* (réutilise linkedin-mcp/src/linkedin.ts)
│       │   └── whatsapp.ts  enregistre les outils whatsapp_* (réutilise whatsapp-mcp/src/*)
│       ├── media.ts         téléchargement sécurisé des media_urls
│       └── admin.ts         /admin/linkedin/connect, /admin/linkedin/callback, /admin/whatsapp (QR)
├── docker-compose.yml       NOUVEAU
├── .env.example             NOUVEAU (racine)
└── docs/DEPLOIEMENT-VPS.md  (ce fichier)
```

Pour réutiliser le code, on fait des modules importables : on extrait les fonctions pures de `linkedin-mcp/src/linkedin.ts` et `whatsapp-mcp/src/{db,paths}.ts` (sans le `server.connect(stdio)`). Le plus simple est d'utiliser des workspaces npm à la racine (`"workspaces": ["linkedin-mcp","whatsapp-mcp","gateway"]`).

### 2.2 Gateway : serveur MCP HTTP

- SDK `@modelcontextprotocol/sdk` (>= 1.32) : `StreamableHTTPServerTransport` sur `POST/GET/DELETE /mcp`, en mode stateful (session id en en-tête `Mcp-Session-Id`).
- Les outils exposés sont **les mêmes noms** qu'en local :
  `linkedin_whoami`, `linkedin_publish_post`, `linkedin_delete_post`, `linkedin_save_draft`, `linkedin_list_drafts`, `linkedin_delete_draft`,
  `whatsapp_status`, `whatsapp_list_chats`, `whatsapp_get_messages`, `whatsapp_search_messages`, `whatsapp_get_media`, `whatsapp_send_message`.
- Middleware `requireBearerAuth` du SDK sur `/mcp`. Sans token valide, il répond **401** avec
  `WWW-Authenticate: Bearer resource_metadata="https://mcp.<domaine>/.well-known/oauth-protected-resource"`.
  Claude exige un vrai 401 ; un 200 avec cet en-tête est ignoré.
- Le chemin de `FREELANCER_CONNECTORS_DIR` pointe vers `/data`. Le code actuel lit `~/.config/freelancer-connectors`, cette variable d'environnement existe déjà dans les deux packages.

### 2.3 Gateway : serveur OAuth 2.1 intégré (utilisateur unique)

Utiliser `mcpAuthRouter` du SDK avec un `OAuthServerProvider` maison :

| Exigence Claude | Implémentation |
|---|---|
| Protected Resource Metadata (RFC 9728) | `GET /.well-known/oauth-protected-resource` → `{ "resource": "https://mcp.<domaine>/mcp", "authorization_servers": ["https://mcp.<domaine>"], "scopes_supported": ["mcp"] }`. **`resource` doit être exactement l'URL saisie dans Claude.** |
| AS Metadata (RFC 8414) | `GET /.well-known/oauth-authorization-server` (fourni par `mcpAuthRouter`), avec `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none","client_secret_post"]` et `scopes_supported: ["mcp","offline_access"]` |
| DCR (RFC 7591) | `POST /register` en JSON, clients stockés dans SQLite. Limite : 20 enregistrements par IP et par heure. Purger les clients jamais utilisés au bout de 30 jours. |
| PKCE S256 | obligatoire, refuser `plain` |
| Redirect URIs | accepter **exactement** `https://claude.ai/api/mcp/auth_callback`, plus le loopback Claude Code `http://localhost:<port>/callback` et `http://127.0.0.1:<port>/callback` **sans vérifier le port**. Refuser tout le reste. |
| `/token` | accepte `application/x-www-form-urlencoded`. Access token opaque valable 1 h, refresh token 30 jours, **rotation** du refresh token à chaque usage, `invalid_grant` si invalide. Réponse en moins d'une seconde (Claude coupe à 10 s). |
| Consentement | page `/authorize`. Si pas de session admin : redirection vers `/login`, puis écran « Autoriser *claude.ai* à accéder à tes connecteurs ? », avec le **hostname du redirect_uri bien visible** (exigence de la spec MCP). |
| Login admin | mot de passe (hash **argon2id** dans `ADMIN_PASSWORD_HASH`) + **TOTP** (`ADMIN_TOTP_SECRET`, appli Authenticator). Cookie de session `HttpOnly; Secure; SameSite=Lax`, 12 h. Anti-bruteforce : 5 essais, puis blocage de 15 min par IP. |
| Révocation | `/admin` : bouton « Révoquer tous les tokens », qui vide la table des tokens. |

Les tokens sont stockés **hashés** (SHA-256) dans `data/oauth/oauth.db`, jamais en clair.

### 2.4 Gateway : pages d'administration (derrière le login)

- `GET /admin` : état de LinkedIn (connecté, expiration du token) et de WhatsApp (état du bridge), liste des clients OAuth, bouton de révocation.
- `GET /admin/linkedin/connect` : lance l'OAuth LinkedIn avec les scopes `openid profile email w_member_social` et la redirection `https://mcp.<domaine>/admin/linkedin/callback`. On reprend la logique de `linkedin-mcp/src/auth.ts`, en remplaçant le serveur localhost par cette route. Le token est écrit dans `/data/linkedin/linkedin-token.json`.
- `GET /admin/whatsapp` : affiche le QR courant (le bridge expose `GET /qr` en interne et renvoie la chaîne `qr`, rendue côté gateway en SVG avec la lib `qrcode`), ou demande un code d'appairage (`POST /pair {phone}`). Ne sert qu'en cas de reliaison.
- **Rappel d'expiration LinkedIn** : `linkedin_whoami` signale déjà les jours restants. On ajoute un avertissement dans la réponse de chaque outil LinkedIn quand il reste moins de 7 jours.

### 2.5 Bridge WhatsApp : ajustements

Fichier `whatsapp-mcp/src/bridge.ts` :
- `listen(PORT, "127.0.0.1")` devient `listen(PORT, process.env.BRIDGE_HOST ?? "127.0.0.1")`. Dans Docker, `BRIDGE_HOST=0.0.0.0`, mais le port n'est **pas** publié (réseau interne uniquement).
- Le token de l'API interne passe par la variable d'environnement `BRIDGE_TOKEN`, partagée par les deux conteneurs, au lieu d'être généré dans `bridge.json`. On garde le fichier en repli pour le mode local.
- Nouvelles routes internes : `GET /qr` (dernier QR ou `null`) et `POST /pair {phone}` (code d'appairage).
- Les garde-fous restent inchangés : 6 s entre deux envois, indicateur « en train d'écrire », 40 envois par jour, verrou nouveaux contacts.
- Arrêt propre sur SIGTERM : `sock.end()` puis fermeture de SQLite, pour que `docker stop` ne corrompe pas `auth.db`.

Côté gateway, `whatsapp_get_media` renvoie déjà l'image en base64 pour que Claude la voie. Pour les autres types de fichiers, on renvoie un **lien signé temporaire** `https://mcp.<domaine>/files/<id>?sig=…` valable 15 min, au lieu d'un chemin disque inutile depuis le téléphone.

### 2.6 Médias depuis n'importe quel appareil : `media_urls`

Dans `linkedin_publish_post`, `linkedin_save_draft` et `whatsapp_send_message`, on ajoute un paramètre `media_urls: string[]` (alternative à `media_paths` / `media_path`).

Fichier `gateway/src/media.ts`, téléchargement sécurisé :
- seulement `https:` ;
- résolution DNS, puis **refus des IP privées, loopback, link-local et metadata** (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, ::1, fc00::/7) : protection SSRF ;
- taille max 500 Mo pour une vidéo, 100 Mo pour un document, 20 Mo pour une image ; timeout de 60 s ; vérification du Content-Type ;
- écriture dans `/data/tmp/<uuid>.<ext>`, suppression après envoi, plus un cron interne qui purge les fichiers de plus d'une heure.

### 2.7 Dockerfiles

`gateway/Dockerfile` et `whatsapp-mcp/Dockerfile` (même modèle) :
```dockerfile
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY linkedin-mcp/package*.json linkedin-mcp/
COPY whatsapp-mcp/package*.json whatsapp-mcp/
COPY gateway/package*.json gateway/
RUN npm ci
COPY . .
RUN npm run build --workspaces

FROM node:22-bookworm-slim
ENV NODE_ENV=production NODE_OPTIONS=--no-warnings
WORKDIR /app
COPY --from=build /app /app
USER node
# gateway : CMD ["node","gateway/dist/server.js"]
# bridge  : CMD ["node","whatsapp-mcp/dist/bridge.js"]
```
Il faut Node **22.13 ou plus récent** (`node:sqlite`). Le conteneur tourne en utilisateur `node` (uid 1000), donc les volumes doivent appartenir à 1000:1000.

### 2.8 `docker-compose.yml` (racine du repo)

```yaml
services:
  gateway:
    build: { context: ., dockerfile: gateway/Dockerfile }
    restart: unless-stopped
    env_file: .env
    environment:
      FREELANCER_CONNECTORS_DIR: /data
      BRIDGE_URL: http://whatsapp-bridge:8766
    volumes: [ "./data:/data" ]
    ports: [ "127.0.0.1:8080:8080" ]     # exposé seulement au reverse proxy local
    depends_on: [ whatsapp-bridge ]
    networks: [ internal, proxy ]
    healthcheck:
      test: ["CMD","node","-e","fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s

  whatsapp-bridge:
    build: { context: ., dockerfile: whatsapp-mcp/Dockerfile }
    restart: unless-stopped
    stop_grace_period: 20s
    env_file: .env
    environment:
      FREELANCER_CONNECTORS_DIR: /data
      BRIDGE_HOST: 0.0.0.0
    volumes: [ "./data:/data" ]
    networks: [ internal ]               # AUCUN port publié

networks:
  internal: { internal: false }          # le bridge a besoin de sortir vers WhatsApp
  proxy: { external: true }              # à adapter au réseau du reverse proxy existant, ou à supprimer
```
> L'agent VPS adapte la partie `proxy` (réseau Traefik ou Caddy existant, ou simple `127.0.0.1:8080` pour un Nginx sur l'hôte).

### 2.9 `.env.example` (racine)

```dotenv
# URL publique EXACTE (sans slash final)
PUBLIC_URL=https://mcp.example.com
PORT=8080

# Login admin (unique utilisateur)
ADMIN_USERNAME=brightman
ADMIN_PASSWORD_HASH=            # argon2id, généré par: npx argon2-cli -e (ou script gateway: npm run hash-password)
ADMIN_TOTP_SECRET=              # base32, généré par: npm run totp-secret (affiche aussi le QR à scanner)
SESSION_SECRET=                 # 64 caractères aléatoires: openssl rand -hex 32

# Secret partagé gateway <-> bridge
BRIDGE_TOKEN=                   # openssl rand -hex 32

# LinkedIn (app développeur existante)
LINKEDIN_CLIENT_ID=
LINKEDIN_CLIENT_SECRET=
LINKEDIN_VERSION=202608

# WhatsApp garde-fous
WHATSAPP_DAILY_LIMIT=40
WHATSAPP_MIN_GAP_MS=6000
TZ=Africa/Douala
```

### 2.10 Tests à livrer avec la phase A

- Unitaires : redirect URIs (claude.ai accepté, loopback avec n'importe quel port accepté, `https://evil.com` refusé), PKCE, rotation du refresh token, SSRF de `media.ts`.
- Intégration : lancer le client MCP du SDK en HTTP avec un flux OAuth complet (DCR, authorize, token, appel `linkedin_whoami`) contre le gateway en local.
- Le CI GitHub Actions lance build + tests sur chaque PR.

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
/opt/freelancer-connectors/            ← git clone du repo (tag v1.0.0)
├── docker-compose.yml                 (du repo)
├── docker-compose.override.yml        (optionnel, spécifique au VPS : réseau proxy, labels Traefik…)
├── .env                               (secrets, chmod 600, JAMAIS commité)
└── data/                              (chmod 700, uid 1000)
    ├── oauth/oauth.db
    ├── linkedin/linkedin-token.json   (copié depuis le Mac)
    ├── linkedin/linkedin-drafts.json  (copié depuis le Mac, si présent)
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
cd /opt/freelancer-connectors && git checkout v1.0.0
mkdir -p data/{oauth,linkedin,whatsapp,tmp} && sudo chown -R 1000:1000 data && chmod 700 data
```

### 4.2 Créer `.env`
```bash
cp .env.example .env && chmod 600 .env
# Remplir PUBLIC_URL, LINKEDIN_CLIENT_ID/SECRET (dans ~/Desktop/warap/freelancer-connectors/linkedin-mcp/.env sur le Mac)
openssl rand -hex 32   # → SESSION_SECRET
openssl rand -hex 32   # → BRIDGE_TOKEN
docker compose run --rm gateway npm run -w gateway hash-password   # → ADMIN_PASSWORD_HASH
docker compose run --rm gateway npm run -w gateway totp-secret     # → ADMIN_TOTP_SECRET + QR à scanner avec l'appli Authenticator de Brightman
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

> Le gateway doit faire confiance à `X-Forwarded-*` (`app.set('trust proxy', 1)`) et construire toutes ses URL à partir de `PUBLIC_URL`, jamais à partir de l'en-tête Host.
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
mv linkedin-token.json linkedin-drafts.json linkedin/ 2>/dev/null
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
docker compose build && docker compose up -d
docker compose ps
docker compose logs -f whatsapp-bridge   # attendre "Connected as …"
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
| Révoquer l'accès de Claude | `/admin` > « Révoquer tous les tokens », puis se reconnecter depuis claude.ai |
| Changer le mot de passe | regénérer `ADMIN_PASSWORD_HASH` dans `.env`, puis `docker compose up -d gateway` |

---

## 6. Sécurité et sauvegardes

- **Secrets** : uniquement dans `.env` (chmod 600) et `data/` (chmod 700). Rien dans le repo ni dans les logs. Le gateway masque les tokens dans ses logs.
- **Surface exposée** : seulement `https://mcp.<domaine>`. `/admin`, `/login` et `/files` sont protégés (session admin ou lien signé). Le bridge n'a aucun port publié.
- **Garde-fous WhatsApp actifs côté serveur** : rythme, plafond quotidien, verrou nouveaux contacts. Ils ne dépendent pas de Claude.
- **Rate limiting** sur `/login` (5 essais par 15 min), `/register` (20 par heure et par IP) et `/token`.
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
| A1 | Dev (Claude, dans ce repo) | `gateway/` : MCP HTTP + OAuth + login + admin | |
| A2 | Dev | Ajustements du bridge (2.5), `media_urls` (2.6) | |
| A3 | Dev | Dockerfiles, compose, `.env.example`, tests, tag `v1.0.0` | A1, A2 |
| B1 | Agent VPS | DNS, pare-feu, dossier, reverse proxy (3, 4.1–4.3) | peut démarrer tout de suite |
| B2 | Brightman + agent VPS | Migration des données Mac → VPS (4.4), callback LinkedIn (4.5) | A3, B1 |
| B3 | Agent VPS | `docker compose up`, contrôles curl (4.6) | B2 |
| B4 | Brightman | Connecteur claude.ai, recette téléphone (4.7, 7), nettoyage du Mac (4.8) | B3 |
