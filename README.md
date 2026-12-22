# Paiement QR — MVP

Application de paiement par QR code (Wave, Orange Money, MTN MoMo, Moov Money), basée sur le cahier des besoins.
Deux modes : **simulation** (par défaut, aucun argent réel) et **paiements réels avec CinetPay** (voir plus bas).

## Lancer l'application (Windows / PowerShell)

Il faut **Node.js 22.13 ou plus récent** (`node -v` pour vérifier).

```powershell
cd paiement-qr
npm install
npm start
```

Puis ouvrir **http://localhost:3000** sur le PC.

## Essayer le parcours

1. **Vendeur (PC)** : créer un compte (nom de boutique, numéro, PIN), saisir un produit et un montant, cliquer sur « Générer le QR code ».
2. **Acheteur (téléphone)** : scanner le QR avec l'appareil photo. La page de paiement s'ouvre avec le vendeur et le montant déjà remplis.
3. Choisir le moyen de paiement, saisir son numéro, appuyer sur « Payer ».
4. Sur la page de l'opérateur simulé, saisir un code à 4 chiffres. **0000 fait échouer le paiement**, tout autre code le valide.
5. L'acheteur voit son reçu, et l'écran du vendeur passe à « Payé » tout seul.

**Pour scanner avec un vrai téléphone**, il doit être sur le même Wi-Fi que le PC. Si la page ne s'ouvre pas, autoriser Node.js dans le pare-feu Windows (réseau privé). Sans téléphone, on peut copier le lien affiché sous le QR dans un autre onglet.

Test automatique (serveur lancé, dans un second terminal) :

```powershell
npm test
```

## Ce que couvre ce MVP

| Cahier des besoins | Dans le code |
|---|---|
| QR dynamique, usage unique, durée limitée | `src/payments.js` — le QR ne contient qu'un lien `/pay/<identifiant>` ; expire après 10 min |
| Montant et vendeur relus côté serveur | `src/payments.js` (`initiate`) |
| Webhook signé (HMAC) + revérification auprès de l'opérateur | `src/server.js` (`/webhooks/payment`), `src/payments.js` (`settle`) |
| Idempotence (pas de double validation) | table `webhook_events` + mises à jour conditionnelles |
| États : en attente, en cours, payé, échoué, expiré | table `transactions` |
| Rattrapage si un webhook se perd | `loadTxWithCheck` revérifie le statut |
| PIN haché, limitation des tentatives, plafonds | `src/security.js`, `.env` |
| Journal d'audit | table `audit_log` |
| Suivi vendeur en direct, reçu acheteur | `public/` |

## Organisation

```
src/server.js              routes et sécurité HTTP
src/payments.js            logique de paiement (le cœur)
src/providers/simulator.js opérateur simulé
src/providers/cinetpay.js  passerelle réelle CinetPay
src/providers/index.js     choix de la passerelle
src/db.js                  base SQLite (fichier data.sqlite, créé au démarrage)
public/                    écrans vendeur, acheteur, opérateur simulé
```

Réglages possibles : copier `.env.example` en `.env`.

## Encaisser de vrais paiements avec CinetPay

L'application utilise la **nouvelle API CinetPay** (clé `sk_live_...` + mot de passe API). Vos identifiants sont déjà dans le fichier `.env`.

1. **Vérifier les identifiants** (ne crée aucun paiement) :

   ```powershell
   npm run check:cinetpay
   ```

   Si le message parle d'identifiants incorrects : le **mot de passe API** se définit dans le back-office CinetPay et peut être différent du mot de passe de connexion au compte.
2. **Rendre l'application accessible en https.** CinetPay doit pouvoir appeler votre serveur et y ramener l'acheteur. Pour les essais, un tunnel suffit :

   ```powershell
   ngrok http 3000
   ```

   Copiez l'adresse `https://...` affichée dans `PUBLIC_URL` du fichier `.env`.
3. **Lancer** avec `npm start`. Le terminal doit afficher « Mode RÉEL » et « CinetPay : connexion réussie ».
4. **Premier essai avec 100 ou 200 FCFA** : l'argent est réellement débité.

Ce qui change en mode CinetPay :

- L'acheteur appuie sur « Payer », puis choisit Wave, Orange Money, MTN ou Moov **sur la page CinetPay**.
- Montant : entre 100 et 1 000 000 FCFA (plafond réglable, CinetPay accepte jusqu'à 2 500 000).
- La vente passe à « Payé » seulement si la notification porte le bon jeton **et** si CinetPay confirme le statut `SUCCESS` quand on le lui redemande. Si la notification se perd, la vérification automatique rattrape le paiement.
- **Tout l'argent arrive sur votre compte marchand CinetPay**, quel que soit le vendeur connecté.
- Si CinetPay répond « IP non autorisée », ajoutez l'adresse IP de votre serveur dans le back-office.

**Sécurité du fichier `.env`** : il contient votre clé de production. Ne le mettez jamais sur GitHub (il est déjà exclu par `.gitignore`), ne l'envoyez pas dans un groupe, et changez le mot de passe API dans le back-office s'il a circulé.

Vérifier le branchement sans compte ni argent (faux serveur CinetPay local) :

```powershell
npm run test:cinetpay
```

## Mise en production

L'application est prête à être hébergée (fichiers `Dockerfile` et `render.yaml` fournis). En mode réel, elle **refuse de démarrer** si `PUBLIC_URL` n'est pas une adresse publique en https, pour éviter des paiements que CinetPay ne pourrait pas confirmer.

### Option A : Render (le plus simple)

1. Créez un dépôt GitHub **privé** et envoyez-y le projet. Le fichier `.env` n'est pas envoyé (exclu par `.gitignore`) : c'est voulu.
2. Sur render.com : **New > Blueprint**, puis choisissez le dépôt. Render lit `render.yaml`.
3. Saisissez les secrets demandés : `CINETPAY_API_KEY`, `CINETPAY_API_PASSWORD`, `CINETPAY_CLIENT_EMAIL`, et `PUBLIC_URL` = l'adresse donnée par Render (ex. `https://paiement-qr.onrender.com`).
4. Déployez. Les journaux doivent afficher « Mode RÉEL » et « CinetPay : connexion réussie ».

L'offre gratuite de Render efface les fichiers à chaque redémarrage : il faut l'offre payante avec disque (déjà prévue dans `render.yaml`), sinon l'historique des ventes est perdu.

### Option B : un serveur (VPS) avec Docker

```bash
docker build -t paiement-qr .
docker run -d --restart unless-stopped --name paiement-qr -p 3000:3000 \
  -v paiement-qr-data:/data --env-file .env paiement-qr
```

Placez devant un proxy https (Caddy ou Nginx + Let's Encrypt) pointant vers le port 3000, et votre nom de domaine dans `PUBLIC_URL`.

### Après la mise en ligne

- `https://votre-adresse/health` doit répondre `{"ok":true,"provider":"CinetPay"}`.
- Faites un paiement de **100 FCFA** et vérifiez qu'il apparaît dans le back-office CinetPay.
- Si CinetPay répond « IP non autorisée » (`NOT_ALLOWED`), ajoutez l'adresse IP du serveur dans le back-office.

## Pas encore fait (à prévoir avant tout encaissement réel)

- **Reversement aux vendeurs** et remboursements (aujourd'hui : un seul compte marchand encaisse tout).
- Connexion par **OTP SMS**, notifications push/SMS, export comptable, espace d'administration.
- Application installable (Capacitor autour de ces pages, ou React Native / Flutter) avec scanner intégré.
- PostgreSQL à la place de SQLite quand le volume augmente.
- Validation juridique (BCEAO, ARTCI) et tests d'intrusion.

## Déployer sur AWS (EC2 Ubuntu) en une commande

Réglages dans `deploy/deploy.conf` (IP `54.234.35.241`, utilisateur `ubuntu`, clé `qr.pem`).

1. Copie `qr.pem` à la racine du projet (elle est ignorée par git et n'est jamais envoyée).
2. Dans la console AWS : **EC2 > Security Groups > Inbound rules**, ouvre les ports **22, 80 et 443**.
3. Lance :

| Système | Commande |
|---|---|
| Windows (PowerShell) | `npm run deploy:win` |
| Linux / macOS / WSL / Git Bash | `npm run deploy` |

Options : `-Env` / `--env` (renvoyer le `.env`), `-Logs` / `--logs` (journaux), `-Status` / `--status`, `-Ssh` / `--ssh`.

Le premier déploiement installe Node 22, nginx et un certificat HTTPS gratuit sur
`https://54-234-35-241.sslip.io`, puis l'application en service systemd. Les suivants
remplacent seulement le code (retour automatique à la version précédente si elle ne démarre pas).
Sur le serveur : code dans `/opt/paiement-qr/current`, config dans `/opt/paiement-qr/shared/.env`,
base de données dans `/var/lib/paiement-qr/`.

## Produits et prix

Le vendeur choisit **Skin** ou **Film**, règle la quantité avec − / +, et le total se calcule tout seul.
Les prix se changent dans `.env` (puis `npm run deploy:win -- -Env`) :

```
PRODUCTS=Skin:10000,Film:15000
```
Format `Nom:prix` séparés par des virgules ; on peut ajouter d'autres produits. Le prix est toujours
recalculé par le serveur (le téléphone n'envoie que le produit et la quantité).
