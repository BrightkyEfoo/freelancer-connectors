# whatsapp-mcp

Connecteur MCP qui permet à Claude de **lire, chercher et envoyer des messages sur ton WhatsApp perso**.

> ⚠️ **À lire avant de commencer.** WhatsApp n'a pas d'API officielle pour les comptes perso. Ce connecteur utilise [Baileys](https://baileys.wiki), une librairie non officielle qui se connecte comme WhatsApp Web, en « appareil lié ». C'est contraire aux conditions de WhatsApp, et **un numéro peut être banni**, surtout en cas d'envois en masse ou à des inconnus. Usage conseillé : lire et chercher librement, n'envoyer qu'à des gens qui t'écrivent déjà, jamais de prospection en masse. Pour tester sans risque, commence avec un numéro secondaire.

## Comment ça marche

```
Téléphone WhatsApp ──(appareil lié)── bridge (tourne en fond sur ton Mac)
                                         │ écrit dans ~/.config/freelancer-connectors/whatsapp/messages.db
                                         │ API locale 127.0.0.1:8766 (protégée par un token)
Claude ── serveur MCP (lit la base, envoie via le bridge)
```

- Le **bridge** garde la session WhatsApp ouverte et enregistre tes discussions dans une base SQLite **sur ton Mac**. Rien ne passe par un serveur tiers.
- Le **serveur MCP** est lancé par Claude. Il lit la base et passe par le bridge pour envoyer.

## Outils exposés à Claude

| Outil | Ce qu'il fait |
|---|---|
| `whatsapp_status` | Bridge connecté ou non, nombre de discussions et de messages enregistrés |
| `whatsapp_list_chats` | Discussions récentes, avec les non lus et le dernier message (filtres : nom, non lus, groupes) |
| `whatsapp_get_messages` | Lire une discussion, désignée par un nom, un numéro (`+237…`) ou un jid |
| `whatsapp_search_messages` | Recherche dans tous les messages, ou dans une seule discussion |
| `whatsapp_get_media` | Ouvrir une photo, une vidéo, une note vocale ou un document reçu. Claude **voit** les images ; les autres fichiers sont enregistrés sur ton Mac |
| `whatsapp_send_message` | Envoyer un texte ou un fichier. Images et vidéos s'affichent directement dans la discussion ; avec `as_document`, elles partent en pièce jointe (qualité d'origine). Un audio peut partir en note vocale. Les PDF, Word, Excel… partent en pièce jointe |
| `whatsapp_status_audience` | Qui verrait un statut publié maintenant, et les statuts publiés par Claude depuis 24 h |
| `whatsapp_publish_status` | Publier un statut (24 h) : texte sur fond coloré, image JPG/PNG ou vidéo MP4 avec légende |
| `whatsapp_delete_status` | Supprimer pour tout le monde un statut publié par Claude |

Claude doit toujours te montrer le destinataire et le texte, puis attendre ton OK avant d'envoyer.

## Installation

Il faut **Node 22.13 ou plus récent** (`node -v`).

```bash
cd whatsapp-mcp
npm install
npm run bridge
```
Un **QR code** s'affiche dans le terminal. Sur ton téléphone, va dans WhatsApp > Réglages > **Appareils connectés** > Connecter un appareil, puis scanne le code.

Si le QR ne passe pas, utilise un code d'appairage : `npm run bridge -- --pair 2376XXXXXXXX` (ton numéro avec l'indicatif, sans le +). Ensuite, dans WhatsApp : Connecter un appareil > *Connecter avec un numéro de téléphone*, et saisis le code à 8 caractères.

Une fois connecté, l'historique récent se synchronise : le terminal affiche « History sync… ». Laisse tourner quelques minutes.

### Faire tourner le bridge en fond
Le bridge doit tourner pour recevoir les nouveaux messages et pour envoyer. Avec pm2, que tu as déjà :
```bash
npm run build
pm2 start dist/bridge.js --name whatsapp-bridge --node-args="--no-warnings"
pm2 save
```
`pm2 logs whatsapp-bridge` pour voir ce qui se passe, `pm2 stop whatsapp-bridge` pour l'arrêter.

### Brancher dans Claude Code
```bash
claude mcp add -s user whatsapp -- "$(which node)" --no-warnings /CHEMIN/ABSOLU/whatsapp-mcp/dist/index.js
```

## Exemples
- « Qu'est-ce que j'ai comme WhatsApp non lus ? Résume-les. »
- « Retrouve le message où Paul parlait du devis. »
- « Réponds à Paul : “Je te l'envoie demain matin” », puis Claude te montre le message et attend ton OK.
- « Envoie le PDF /Users/macbookpro/Desktop/devis.pdf à +237 6XX XX XX XX avec “Voici le devis” ».

## Statuts et confidentialité
Un statut part toujours selon le réglage de ton téléphone (WhatsApp > Réglages > Confidentialité > Statut) : *Mes contacts*, *Mes contacts sauf…* ou *Partager seulement avec…*. Avec un appareil lié, c'est l'expéditeur qui dresse la liste des destinataires. Le bridge relit donc, juste avant chaque publication, ton réglage, ton carnet d'adresses et tes contacts bloqués.

En cas de doute (réglage illisible, liste personnalisée non prise en charge, personne exclue impossible à identifier), **rien n'est publié**. L'audience ne se change pas depuis Claude, seulement sur le téléphone.

## Garde-fous anti-blocage
Aucun outil ne peut garantir à 100 % que WhatsApp ne bloquera pas un numéro. Le bridge applique quand même les règles qui évitent les cas classiques :
- **Rythme humain** : un message à la fois, au moins 6 secondes d'écart avec un délai aléatoire, et l'indicateur « en train d'écrire… » avant chaque envoi.
- **Plafond quotidien** : 40 messages par jour envoyés via Claude. Réglable avec `WHATSAPP_DAILY_LIMIT`.
- **Statuts** : 5 par jour au maximum via Claude, réglable avec `WHATSAPP_STATUS_DAILY_LIMIT`.
- **Verrou nouveaux contacts** : refus d'écrire à un numéro avec qui tu n'as jamais échangé, sauf si tu le confirmes explicitement (`allow_new_contact`). C'est la première cause de bannissement.
- **Discrétion** : le bridge ne te met pas « en ligne » et ne coupe pas les notifications de ton téléphone.
- À éviter quand même : les messages identiques à beaucoup de gens, et les liens raccourcis envoyés à des inconnus.

## Bon à savoir
- Les messages reçus pendant que le bridge est arrêté sont rattrapés à la reconnexion, dans la limite de ce que WhatsApp renvoie.
- Si tu supprimes l'appareil lié sur ton téléphone, le bridge reste en marche mais déconnecté. Sur le VPS, clique sur « Relier avec un nouveau QR » dans `/admin/whatsapp`. En local, arrête le bridge, supprime `~/.config/freelancer-connectors/whatsapp/auth.db` et relance `npm run bridge`.
- Un seul bridge à la fois par compte.
- Le compteur de non lus est une approximation. Il se remet à zéro quand tu lis la discussion sur ton téléphone.
