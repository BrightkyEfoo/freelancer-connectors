<p align="center"><img src="assets/banniere-linkedin-2256x382.png" alt="Brightky Connectors" width="100%"></p>

# freelancer-connectors

Des connecteurs (serveurs MCP) qui permettent à un freelance de piloter ses comptes depuis Claude.

| Connecteur | Statut |
|---|---|
| [`linkedin-mcp`](linkedin-mcp/) : publier sur son profil LinkedIn perso (API officielle), rechercher et lire des posts publics (Apify, gratuit) | v0.4 (images, vidéo, carrousel PDF, liens média, recherche et lecture) |
| [`facebook-mcp`](docs/FACEBOOK.md) : publier et programmer sur ses Pages Facebook (API officielle), via le gateway | v0.1 (texte, lien, photos, vidéo) |
| [`whatsapp-mcp`](whatsapp-mcp/) : lire, chercher et envoyer sur son WhatsApp perso, publier des statuts | v0.3 (médias, garde-fous anti-ban) |
| [`gateway`](gateway/) : les deux connecteurs en un seul serveur MCP distant, protégé par OAuth | v1.0 |
| `linkedin-prospection` : recherche, invitations et messages (service tiers) | à faire |

## Deux façons de l'utiliser

**En local (Claude Code / Desktop sur ta machine)** : `npm install` à la racine du repo (workspaces npm), puis suis le README de chaque connecteur : [LinkedIn](linkedin-mcp/README.md) et [WhatsApp](whatsapp-mcp/README.md).

**Sur ton serveur (partout : web, mobile, Desktop, Claude Code)** : le `gateway` expose les deux connecteurs à l'adresse `https://mcp.<ton-domaine>/mcp`, que tu ajoutes comme connecteur personnalisé dans Claude. Connexion par mot de passe + code TOTP, un seul utilisateur.

```bash
cp .env.example .env && chmod 600 .env   # puis remplis-le (voir les commentaires)
docker compose up -d --build
```
Guide complet (reverse proxy, migration depuis le Mac, recette) : [docs/DEPLOIEMENT-VPS.md](docs/DEPLOIEMENT-VPS.md).

Projet construit en public. Tes tokens et tes messages restent sur ta machine ou ton serveur : rien ne passe par un service tiers.

## Déploiement automatique (VPS)

Chaque push sur `main` lance la CI (`.github/workflows/ci.yml`) : installation, build,
tests. Si tout passe, et seulement pour `main`, elle se connecte au VPS et lance le
déploiement du commit poussé. Un push sur une autre branche, ou une pull request, ne
lance que le build et les tests.

Côté serveur, la clé de la CI ne peut rien faire d'autre : dans `authorized_keys`,
elle est bornée par `restrict,command="/srv/infra/scripts/deploy-connectors.sh"`
(pas de shell, pas de pty, pas de tunnel). Le script vérifie que le commit est bien
sur `origin/main`, avance le dépôt du serveur en avance rapide seulement, reconstruit
l'image, redémarre la passerelle, et ne redémarre le pont WhatsApp que si
`whatsapp-mcp/`, `package-lock.json`, le `Dockerfile` ou `docker-compose.yml` ont
changé : chaque reconnexion se voit chez WhatsApp, on les limite. Il vérifie ensuite
`/healthz` et, s'il a redémarré le pont, qu'il est reconnecté. Un échec fait échouer
le run, et GitHub l'annonce par e-mail.

Secrets du dépôt (Settings > Secrets and variables > Actions) :

| Secret | Contenu |
|---|---|
| `VPS_DEPLOY_KEY` | Clé privée ed25519 réservée au déploiement |
| `VPS_KNOWN_HOSTS` | Empreinte épinglée du serveur (ligne `known_hosts`) |
| `VPS_HOST` | `utilisateur@adresse` du serveur |

**Révoquer la clé** : sur le serveur, supprimer la ligne qui finit par
`deploy-connectors-ci` dans `~/.ssh/authorized_keys`, puis
`gh secret delete VPS_DEPLOY_KEY -R BrightkyEfoo/freelancer-connectors`. Les
déploiements s'arrêtent aussitôt ; le service en place continue de tourner.

### Être prévenu

- **Redémarrage du pont** : une fois reconnecté, le pont écrit dans votre propre
  discussion WhatsApp « Bridge WhatsApp redémarré à HH:MM (raison : déploiement
  <commit> / redémarrage du service), reconnecté ». Un seul message par démarrage,
  aucun si le précédent date de moins de 10 minutes (pas de rafale si le pont
  redémarre en boucle). Ce message ne passe pas par la file d'envoi et ne compte pas
  dans la limite quotidienne.
- **WhatsApp débranché** : la passerelle interroge le pont chaque minute. Session
  déconnectée (`logged_out`), ou pas de reconnexion après 5 minutes : un e-mail via
  Resend ; un autre au retour ; jamais deux pour le même état dans l'heure. À régler
  dans `.env` : `RESEND_API_KEY`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` (expéditeur
  sur un domaine vérifié dans Resend). Sans clé, rien n'est envoyé et rien n'échoue.
- **/admin** affiche l'heure du dernier redémarrage du pont et sa version.
