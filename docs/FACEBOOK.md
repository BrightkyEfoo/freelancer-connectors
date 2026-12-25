# Connecter une Page Facebook

Claude peut publier sur une **Page** Facebook que tu gères. Facebook ne permet à aucune application de publier sur un **profil personnel** depuis 2018.

C'est gratuit. Tant que tu es le seul utilisateur, avec un rôle sur l'app Meta, il n'y a ni App Review ni vérification d'entreprise à passer.

Dans ce guide, `mcp.<domaine>` est l'adresse du gateway.

## 1. Côté Meta (toi)

Les noms des boutons peuvent changer : Meta remanie souvent ce tableau de bord.

1. Si tu n'as pas de Page, crées-en une : https://www.facebook.com/pages/create
2. Sur https://developers.facebook.com/apps, crée une app avec le cas d'usage « Manage everything on your Page » (« Tout gérer sur votre Page »).
3. Dans ce cas d'usage, ajoute les autorisations `pages_manage_posts` et `pages_read_engagement`. `pages_show_list` et `business_management` y sont déjà.
4. Dans les réglages OAuth de Facebook Login, ajoute l'URI de redirection : `https://mcp.<domaine>/admin/facebook/callback`
5. Dans les paramètres généraux de l'app, renseigne :
   - l'icône : `assets/brightky-icon-512.png`
   - la politique de confidentialité : `https://mcp.<domaine>/privacy`
   - la suppression des données : `https://mcp.<domaine>/privacy`
   - une catégorie
6. **Publie l'app** (« Publish », puis « Go live »). Sinon, les posts ne sont visibles que par les personnes qui ont un rôle sur l'app.

## 2. Côté VPS (agent VPS)

Ajouter dans `.env`, puis recréer le conteneur avec `docker compose up -d gateway` :

```
FACEBOOK_APP_ID=
FACEBOOK_APP_SECRET=
PRIVACY_CONTACT=
```

`PRIVACY_CONTACT` est l'adresse affichée publiquement sur `/privacy`. Si l'app utilise « Facebook Login for Business », ajouter aussi `FACEBOOK_LOGIN_CONFIG_ID`.

L'étape 1.5 demande que `/privacy` réponde déjà, donc le gateway à jour doit être déployé avant.

## 3. Connexion

Ouvre `https://mcp.<domaine>/admin`, clique sur « Connecter Facebook » et choisis ta ou tes Pages. Si Claude ne voit pas les nouveaux outils, déconnecte puis reconnecte le connecteur.

Les jetons de Page sont enregistrés dans `data/facebook-pages.json`. Ils n'ont pas de date d'expiration, mais Facebook peut les invalider (changement de mot de passe, accès retiré). Dans ce cas, clique sur « Reconnecter Facebook ».

## Outils

| Outil | Rôle |
|---|---|
| `facebook_status` | Pages connectées, et vérification de l'accès |
| `facebook_publish_post` | texte, lien, 1 à 10 photos ou 1 vidéo, tout de suite ou programmé (de 10 minutes à 30 jours) |
| `facebook_list_posts` | derniers posts, ou posts programmés |
| `facebook_delete_post` | supprimer un post |
