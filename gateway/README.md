# gateway

Serveur MCP distant qui expose les outils de [`linkedin-mcp`](../linkedin-mcp/), [`facebook-mcp`](../docs/FACEBOOK.md) et [`whatsapp-mcp`](../whatsapp-mcp/) en **Streamable HTTP**, avec son propre serveur **OAuth 2.1** pour un seul utilisateur (DCR + PKCE, login mot de passe + TOTP). Ajoute `https://mcp.<domaine>/mcp` comme connecteur personnalisé dans Claude et les outils sont disponibles partout.

Déploiement : voir [docs/DEPLOIEMENT-VPS.md](../docs/DEPLOIEMENT-VPS.md).

## Routes
| Route | Rôle |
|---|---|
| `POST /mcp` | MCP (token Bearer obligatoire) |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | découverte OAuth |
| `/register`, `/authorize`, `/token`, `/revoke` | OAuth 2.1 |
| `/login`, `/consent` | connexion admin (mot de passe + TOTP) et autorisation |
| `/admin` | état LinkedIn / Facebook / WhatsApp, connexion LinkedIn et Facebook, QR WhatsApp, déconnexion des apps |
| `/files/<id>` | liens signés (15 min) vers les médias WhatsApp reçus |
| `/healthz` | supervision |

## Commandes
```bash
npm run build -w gateway
npm test -w gateway                       # tests du flux OAuth complet, SSRF, liens signés
node gateway/dist/cli.js hash-password    # → ADMIN_PASSWORD_HASH
node gateway/dist/cli.js totp-secret      # → ADMIN_TOTP_SECRET + QR à scanner
node gateway/dist/cli.js secret           # → SESSION_SECRET, BRIDGE_TOKEN
```

## Sécurité, en bref
- Tokens OAuth stockés hashés (SHA-256), access 1 h, refresh 30 jours avec rotation.
- Redirections OAuth limitées à Claude (claude.ai / claude.com) et aux ports locaux (Claude Code).
- Pas de chemins de fichiers locaux côté serveur : seulement des liens https publics (protection SSRF).
- Les garde-fous WhatsApp (rythme, plafond quotidien, verrou nouveaux contacts) restent dans le bridge.
