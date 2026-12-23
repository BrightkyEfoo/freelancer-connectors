# linkedin-mcp

Serveur MCP qui permet à Claude de publier et de commenter avec **ton profil LinkedIn personnel**, via l'API officielle de LinkedIn (produit « Share on LinkedIn », scope `w_member_social`).

## Outils exposés à Claude

| Outil | Ce qu'il fait |
|---|---|
| `linkedin_whoami` | Compte connecté et expiration du token |
| `linkedin_save_draft` / `linkedin_list_drafts` / `linkedin_delete_draft` | Brouillons gardés en local, rien n'est envoyé |
| `linkedin_publish_post` | Publie un texte seul ou avec des médias : 1 à 20 images, 1 vidéo, 1 PDF en carrousel ou un lien. Publie aussi un brouillon via `draft_id` |
| `linkedin_delete_post` | Supprime un post grâce à son URN |
| `linkedin_comment` | Commente un post (le tien ou celui d'un autre) à partir de son lien, ou répond à un commentaire si tu donnes le lien du commentaire |
| `linkedin_delete_comment` | Supprime un de tes commentaires grâce à son URN ou son lien |
| `linkedin_search_posts` | Recherche des posts publics : mots-clés avec AND/OR/NOT, date, type de contenu, auteur, entreprise, métier, secteur |
| `linkedin_get_post` | Lit un post en entier : texte, compteurs, liens des médias |
| `linkedin_get_comments` | Lit les commentaires d'un post, avec leurs réponses |
| `linkedin_get_media` | Ouvre les images et les pages de carrousel d'un post pour que Claude les voie |

Claude doit toujours te montrer le texte final et attendre ton OK avant de publier. C'est écrit dans la description de l'outil, et Claude Desktop te demande aussi d'approuver chaque appel.

## Installation (environ 15 minutes, une seule fois)

### 1. Créer l'app LinkedIn
1. Va sur <https://www.linkedin.com/developers/apps> puis **Create app**.
2. Renseigne le nom de l'app (par ex. « Brightky Connectors »), une **LinkedIn Page** et un logo. La page est obligatoire : si tu n'en as pas, crée une page entreprise simple, ça prend une minute. Accepte les conditions.
3. Dans l'onglet **Products**, ajoute ces deux produits, qui sont accordés tout de suite :
   - **Sign In with LinkedIn using OpenID Connect**
   - **Share on LinkedIn**
4. Dans l'onglet **Auth** :
   - Sous *Authorized redirect URLs*, ajoute `http://localhost:8765/callback`.
   - Copie le **Client ID** et le **Primary Client Secret**.

### 2. Installer et se connecter
```bash
cd linkedin-mcp
npm install
cp .env.example .env      # puis colle le Client ID et le Client Secret dedans
npm run auth              # ouvre LinkedIn dans le navigateur ; accepte l'accès
```
Le token est enregistré dans `~/.config/freelancer-connectors/linkedin-token.json` (lisible par toi seul). **Il expire au bout de 60 jours** : il suffit alors de relancer `npm run auth`. LinkedIn ne donne pas de « refresh token » aux apps standard.

### 3. Brancher dans Claude
**Claude Desktop** : ouvre *Réglages > Développeur > Modifier la config* (`~/Library/Application Support/Claude/claude_desktop_config.json`) et ajoute :
```json
{
  "mcpServers": {
    "linkedin": {
      "command": "node",
      "args": ["/CHEMIN/ABSOLU/linkedin-mcp/dist/index.js"]
    }
  }
}
```
Redémarre ensuite Claude Desktop.

**Claude Code** :
```bash
claude mcp add linkedin -- node /CHEMIN/ABSOLU/linkedin-mcp/dist/index.js
```

### 4. Tester
Dans Claude : « Qui est connecté sur LinkedIn ? », puis « Prépare un brouillon de post sur … », puis « Publie le brouillon en mode CONNECTIONS ». Pour un premier essai discret, publie en `CONNECTIONS` puis supprime le post.

## Bon à savoir
- Limite de 3 000 caractères par post.
- Les caractères `( ) [ ] { } < > @ | * _ ~ \` sont échappés automatiquement. Sans ça, LinkedIn coupe le post sans prévenir. Les `#hashtags` restent cliquables.
- Médias, un seul type par post :
  - **Images** : 1 à 20 (JPG, PNG, GIF). À partir de 2, LinkedIn les affiche en grille.
  - **Vidéo** : 1 seule (MP4 ou MOV, 500 Mo max, entre 3 s et 30 min). Le connecteur attend la fin du traitement par LinkedIn avant de publier, jusqu'à 3 min.
  - **Document** : 1 seul (PDF, PPTX ou DOCX, 100 Mo max), affiché en carrousel à faire défiler. `media_title` est obligatoire.
  - **Lien** : `article_url`, à utiliser sans média.
- Les fichiers sont donnés par leur chemin absolu sur ton Mac, par ex. `/Users/macbookpro/Desktop/visuel.png`.
- Erreur 426 : la version d'API est retirée. Mets `LINKEDIN_VERSION=AAAAMM` (un mois récent) dans l'env du serveur.
- Erreur 403 : vérifie que le produit « Share on LinkedIn » est bien ajouté, puis relance `npm run auth`.
- Commentaires :
  - Copie le lien depuis LinkedIn : menu ··· du post, puis « Copier le lien vers le post ». Les liens courts `lnkd.in` ne sont pas lus.
  - 1 250 caractères max, texte brut, sans mention cliquable ni image.
  - Ils passent par `/v2/socialActions`. L'équivalent versionné `/rest/socialActions` est réservé aux apps « Community Management ».
- Recherche et lecture (l'API officielle ne le permet pas) :
  - Passe par des extracteurs publics sur Apify, **sans utiliser ton compte LinkedIn**. Seuls les posts publics sont lus.
  - Crée un compte gratuit sur <https://console.apify.com/sign-up> (sans carte), copie le jeton dans *Settings > API & Integrations* et mets-le dans `APIFY_TOKEN` (en local : l'env du serveur MCP).
  - Le forfait gratuit donne 5 $ de crédit par mois, soit environ 2 500 posts ou commentaires. Reste sur ce forfait et n'ajoute pas de carte : une fois le crédit épuisé, les lectures s'arrêtent jusqu'au mois suivant. Chaque appel est plafonné à 0,25 $ de crédit.
  - Vidéos et fichiers PDF : Claude reçoit le lien, il ne peut pas les regarder. Les pages d'un carrousel sont lues en images quand la source les donne.
  - Extraire des données de LinkedIn est contraire à ses conditions d'utilisation, même via un tiers : garde un usage personnel et modéré.
- Ce connecteur ne fait **pas** de prospection (recherche, invitations, messages) : l'API officielle ne le permet pas. Ce sera l'étape 3 du plan.
