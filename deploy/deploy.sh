#!/usr/bin/env bash
# Déploie PaiementQR sur l'instance AWS EC2 (Linux, macOS, WSL ou Git Bash sous Windows).
#
#   npm run deploy            -> envoie le code et redémarre l'application
#   npm run deploy -- --env   -> envoie aussi ton fichier .env (clés CinetPay)
#   npm run deploy -- --logs  -> affiche les journaux du serveur en direct
#   npm run deploy -- --ssh   -> ouvre un terminal sur le serveur
#   npm run deploy -- --check -> diagnostic CinetPay depuis le serveur
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC1091
source <(sed 's/\r$//' deploy/deploy.conf)

MODE=deploy; SEND_ENV=0
for a in "$@"; do
  case "$a" in
    --env) SEND_ENV=1 ;;
    --logs) MODE=logs ;;
    --ssh) MODE=ssh ;;
    --status) MODE=status ;;
    --check) MODE=check ;;
    *) echo "Option inconnue : $a"; exit 1 ;;
  esac
done

AUTO=0; [ -z "${DOMAIN:-}" ] && AUTO=1
DOMAIN="${DOMAIN:-${SERVER_IP//./-}.sslip.io}"

# --- Clé SSH
KEY=""
for c in "$SSH_KEY" "$ROOT/$SSH_KEY" "$ROOT/deploy/$SSH_KEY" "$HOME/.ssh/$SSH_KEY" "$HOME/Downloads/$SSH_KEY" "$HOME/Téléchargements/$SSH_KEY"; do
  [ -f "$c" ] && { KEY="$c"; break; }
done
[ -n "$KEY" ] || { echo "Clé $SSH_KEY introuvable. Copie-la à la racine du projet (elle ne sera jamais envoyée ni publiée)."; exit 1; }
chmod 400 "$KEY" 2>/dev/null || true

TARGET="$SERVER_USER@$SERVER_IP"
CHECK_CMD="echo '== Configuration'; sudo grep -E '^(PAYMENT_PROVIDER|PUBLIC_URL)=' /opt/paiement-qr/shared/.env; sudo grep -q '^CINETPAY_API_KEY=sk_' /opt/paiement-qr/shared/.env && echo 'CINETPAY_API_KEY=present' || echo 'CINETPAY_API_KEY=ABSENTE'; echo; echo '== IP publique du serveur (a autoriser chez CinetPay)'; curl -s -m 5 https://checkip.amazonaws.com; echo; echo '== Test de connexion CinetPay depuis le serveur'; cd /opt/paiement-qr/current && sudo -u paiementqr node test/check-cinetpay.js 2>/dev/null; echo; echo '== Dernieres erreurs de paiement'; sudo journalctl -u paiement-qr --no-pager -n 400 | grep -E 'paiement\]|CinetPay' | tail -n 8"
SSH_OPTS=(-i "$KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=20)

case "$MODE" in
  logs)   exec ssh "${SSH_OPTS[@]}" "$TARGET" 'sudo journalctl -u paiement-qr -f -n 50' ;;
  ssh)    exec ssh "${SSH_OPTS[@]}" "$TARGET" ;;
  status) exec ssh "${SSH_OPTS[@]}" "$TARGET" 'systemctl --no-pager status paiement-qr | head -n 12; curl -s localhost:3000/health; echo' ;;
  check)  exec ssh "${SSH_OPTS[@]}" "$TARGET" "$CHECK_CMD" ;;
esac

echo "==> Connexion à $TARGET"
ssh "${SSH_OPTS[@]}" "$TARGET" 'echo "    connecté à $(hostname)"' || {
  echo "Connexion SSH impossible. Vérifie : instance démarrée, port 22 ouvert dans le Security Group, bonne clé."; exit 1; }

# Pas de .env : on le crée en posant les questions.
if [ ! -f .env ]; then
  echo "Aucun fichier .env dans ce dossier (il contient tes clés CinetPay)."
  read -r -p "Le créer maintenant pour encaisser de vrais paiements ? (o/n) " r
  if [[ "$r" =~ ^[oOyY] ]]; then
    k=""; until [[ "$k" =~ ^sk_(live|test)_ ]]; do read -r -p "Clé API CinetPay (sk_live_... ou sk_test_...) : " k; done
    read -r -s -p "Mot de passe API CinetPay : " pw; echo
    read -r -p "E-mail de contact (Entrée pour ignorer) : " mail
    umask 077
    { echo PAYMENT_PROVIDER=cinetpay; echo "CINETPAY_API_KEY=$k"; echo "CINETPAY_API_PASSWORD=$pw"
      echo QR_TTL_MINUTES=10; echo MIN_AMOUNT=100; echo MAX_AMOUNT=1000000
      [ -n "$mail" ] && echo "CINETPAY_CLIENT_EMAIL=$mail"; } > .env
    SEND_ENV=1; echo "    .env créé"
  fi
fi

# Premier déploiement : on envoie le .env automatiquement s'il existe.
if [ "$SEND_ENV" = 0 ] && [ -f .env ] && ! ssh "${SSH_OPTS[@]}" "$TARGET" 'sudo test -f /opt/paiement-qr/shared/.env'; then
  SEND_ENV=1
fi

echo "==> Préparation de l'archive"
TMPD="$(mktemp -d)"; ARCHIVE="$TMPD/paiement-qr-$(date +%Y%m%d%H%M%S).tgz"
tar -czf "$ARCHIVE" \
  --exclude=node_modules --exclude='.env' --exclude='*.sqlite*' --exclude='*.pem' \
  --exclude=.git --exclude='*.zip' --exclude=deploy \
  package.json package-lock.json src public test README.md
echo "    $(du -h "$ARCHIVE" | cut -f1)"

echo "==> Envoi vers le serveur"
FILES=("$ARCHIVE" deploy/remote-install.sh)
scp -q "${SSH_OPTS[@]}" "${FILES[@]}" "$TARGET:/tmp/"
if [ "$SEND_ENV" = 1 ]; then
  [ -f .env ] || { echo "Pas de fichier .env local."; exit 1; }
  scp -q "${SSH_OPTS[@]}" .env "$TARGET:/tmp/paiement-qr.env"
  echo "    .env envoyé"
fi
rm -rf "$TMPD"

echo "==> Installation sur le serveur"
ssh -t "${SSH_OPTS[@]}" "$TARGET" \
  "sed -i 's/\r\$//' /tmp/remote-install.sh && sudo bash /tmp/remote-install.sh /tmp/$(basename "$ARCHIVE") '$DOMAIN' '${CERT_EMAIL:-}' '$AUTO'"
