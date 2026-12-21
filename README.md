<p align="center"><img src="assets/banniere-linkedin-2256x382.png" alt="Brightky Connectors" width="100%"></p>

# freelancer-connectors

Des connecteurs (serveurs MCP) qui permettent à un freelance de piloter ses comptes depuis Claude.

| Connecteur | Statut |
|---|---|
| [`linkedin-mcp`](linkedin-mcp/) : publier sur son profil LinkedIn perso (API officielle) | v0.3 (images, vidéo, carrousel PDF, liens média) |
| [`whatsapp-mcp`](whatsapp-mcp/) : lire, chercher et envoyer sur son WhatsApp perso | v0.3 (médias, garde-fous anti-ban) |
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
