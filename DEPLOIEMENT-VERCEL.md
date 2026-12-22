# Mettre le site en ligne sur Vercel

## 1. Base de données (Turso)
Créez un compte sur turso.tech, puis une base dans une région européenne.
Copiez son URL (`libsql://...`) et créez un jeton d'accès (token).
Les tables se créent toutes seules. Les données d'un ancien `data.sqlite` ne sont pas transférées.

## 2. Envoyer le code
Mettez le dossier sur GitHub puis "Add New > Project" sur vercel.com.
Ou depuis le dossier : `npx vercel` puis `npx vercel --prod`.
Ne changez ni la commande de build ni le dossier de sortie.

## 3. Variables (Project > Settings > Environment Variables)

| Nom | Valeur |
| --- | --- |
| TURSO_DATABASE_URL | l'URL de la base |
| TURSO_AUTH_TOKEN | le jeton Turso |
| WEBHOOK_SECRET | résultat de `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| PUBLIC_URL | https://votre-projet.vercel.app |
| PAYMENT_PROVIDER | simulateur (essais) ou cinetpay (réel) |
| CINETPAY_API_KEY | pour cinetpay : sk_test_... ou sk_live_... |
| CINETPAY_API_PASSWORD | pour cinetpay |
| CINETPAY_CLIENT_EMAIL | pour cinetpay : votre e-mail |

Après avoir ajouté ou modifié une variable, relancez un déploiement (Redeploy).

## 4. Vérifier
Ouvrez `https://votre-projet.vercel.app/health` : la réponse doit contenir `"ok":true`.
Faites ensuite une vente d'essai de bout en bout.

**Attention :** en mode `simulateur`, n'importe qui peut "payer" sans argent. Ne livrez aucun produit dans ce mode.
