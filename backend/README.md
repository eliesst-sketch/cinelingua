# Backend du casting — guide de mise en production

API et page du votant fonctionnelles, **sans aucune dépendance** (Node 20+).

## 1. Lancer en local

```bash
node backend/server.mjs          # API + page du votant + site
node backend/seed.mjs            # (option) 9 candidatures de démonstration validées
```

| URL | Rôle |
|---|---|
| `http://localhost:3000/casting` | Page du votant (classement, votes, capture email) |
| `http://localhost:3000/casting/r/<id>` | Lien personnel d'un candidat |
| `http://localhost:3000/api/leaderboard` | Classement JSON |
| `http://localhost:3000/api/metrics` | Chiffres sincères, dont le coefficient K |
| `http://localhost:3000/casting.html` | La page d'enregistrement (maquette) |

Variables d'environnement : `PORT` (défaut 3000), `VOTE_SALT` (**à changer en prod**), `MODERATION_TOKEN` (défaut `dev-token`, **à changer**).

## 2. Terminologie de l'admin

```bash
# télécharger la file de modération
curl -H "x-admin-token: dev-token" http://localhost:3000/api/admin/entries

# valider une prise (elle devient publique et votable)
curl -X POST -H "content-type: application/json" -H "x-admin-token: dev-token" \
  -d '{"entryId":"entry-xxx","action":"approve"}' \
  http://localhost:3000/api/admin/moderate

# refuser
curl -X POST -H "content-type: application/json" -H "x-admin-token: dev-token" \
  -d '{"entryId":"entry-xxx","action":"reject","note":"bruit de fond"}' \
  http://localhost:3000/api/admin/moderate
```

## 3. Ce que fait déjà le serveur (testé, 24 tests)

- **Envoi de prise** : taille contrôlée (2 Ko à 4 Mo), **consentement obligatoire**, **autorisation parentale obligatoire** pour un mineur.
- **Modération** : rien n'est public avant validation ; tout est journalisé.
- **Votes** : 1 par appareil **et par jour**, plafond de 10 votes/jour, aucune IP stockée (empreinte salée).
- **Audio** : servi uniquement si la prise est validée, jamais listé.
- **Emails** : un seul enregistrement par adresse (insensible à la casse), validation du format.
- **Mesure** : `events` enregistre vues, votes, partages, inscriptions → coefficient viral K calculé.
- **Sécurité** : traversée de répertoire bloquée, admin par jeton, aucune écriture directe côté client.

## 4. Passer de JSON local à Supabase (1 à 2 jours)

| Étape | Action |
|---|---|
| 1 | Créer un projet Supabase, exécuter `backend/schema.sql` |
| 2 | Activer le bucket privé `casting-audio` (URL signées 1 h) |
| 3 | Remplacer les fonctions `loadDb` / `queueSave` par des appels `@supabase/supabase-js` |
| 4 | Le calcul des votes passe en SQL (la vue `leaderboard` existe déjà) |
| 5 | Déployer `site/` sur Vercel et le backend en Supabase Edge Function |
| 6 | Brancher les emails transactionnels (Brevo / Resend) sur la table `waitlist` |

Les tables, index, vues et règles de sécurité sont déjà écrits dans `schema.sql` : le portage consiste surtout à remplacer le stockage, pas à repenser le modèle.

## 5. Règles à ne jamais contourner

1. **Aucun vote acheté ni truqué** — le classement est le seul capital de confiance.
2. **Autorisation parentale** pour tout candidat mineur, avant publication.
3. **Droit de retrait** : un candidat peut demander la dépublication, à tout moment (route `moderate` avec `reject`).
4. **Chiffres sincères** : tant qu'il n'y a pas de partages réels, K reste à 0. On ne l'invente pas.
