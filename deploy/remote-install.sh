#!/usr/bin/env bash
# Exécuté SUR LE SERVEUR (Ubuntu) par deploy.sh / deploy.ps1, avec sudo.
# Idempotent : on peut le relancer à chaque déploiement.
#   usage : sudo bash remote-install.sh <archive.tgz> <domaine> [email]
set -euo pipefail

ARCHIVE="$1"
DOMAIN="$2"
EMAIL="${3:-}"
AUTO="${4:-0}"   # 1 = domaine automatique (sslip.io, repli nip.io)

APP=paiement-qr
APP_USER=paiementqr
BASE=/opt/$APP
DATA=/var/lib/$APP
SHARED=$BASE/shared
PORT=3000
NEW_ENV=/tmp/$APP.env
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m    %s\033[0m\n' "$*"; }
warn() { printf '\033[1;31m    %s\033[0m\n' "$*"; }

# ---------------------------------------------------------------- 1. Paquets
step "Paquets système (nginx, certbot, Node.js 22)"
need_apt=0
for p in nginx certbot python3-certbot-nginx curl ca-certificates; do
  dpkg -s "$p" >/dev/null 2>&1 || need_apt=1
done
if [ "$need_apt" = 1 ]; then
  apt-get update -qq
  apt-get install -y -qq nginx certbot python3-certbot-nginx curl ca-certificates >/dev/null
fi

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'
}
if ! node_ok; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
ok "Node $(node -v), $(nginx -v 2>&1)"

# Petit serveur (t2.micro / t3.micro) : 1 Go de swap pour que npm ne manque pas de mémoire.
if [ "$(swapon --show | wc -l)" = 0 ] && [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "Swap de 1 Go ajouté"
fi

# ------------------------------------------------------- 2. Utilisateur, dossiers
step "Utilisateur et dossiers"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$BASE" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$BASE/releases" "$SHARED" "$DATA"
chown "$APP_USER:$APP_USER" "$DATA"
chmod 750 "$DATA"

# ------------------------------------------------------------ 3. Fichier .env
step "Configuration (.env)"
if [ -f "$NEW_ENV" ]; then
  sed -i -e 's/\r$//' -e '1s/^\xEF\xBB\xBF//' "$NEW_ENV"
  install -m 600 -o root -g "$APP_USER" "$NEW_ENV" "$SHARED/.env"
  shred -u "$NEW_ENV" 2>/dev/null || rm -f "$NEW_ENV"
  ok ".env envoyé depuis ton PC et installé"
elif [ ! -f "$SHARED/.env" ]; then
  warn "Aucun .env sur le serveur : mode simulation (relance avec --env pour envoyer le tien)"
  echo "PAYMENT_PROVIDER=simulateur" > "$SHARED/.env"
fi
# Valeurs imposées par le serveur (adresse publique, port, base de données).
setenv() {
  if grep -q "^$1=" "$SHARED/.env"; then sed -i "s|^$1=.*|$1=$2|" "$SHARED/.env"; else echo "$1=$2" >> "$SHARED/.env"; fi
}
setenv PORT "$PORT"
setenv DB_FILE "$DATA/data.sqlite"
setenv TRUST_PROXY 1
grep -q '^WEBHOOK_SECRET=.' "$SHARED/.env" || setenv WEBHOOK_SECRET "$(openssl rand -hex 32)"
chown root:"$APP_USER" "$SHARED/.env"
chmod 640 "$SHARED/.env"
PROVIDER="$(grep '^PAYMENT_PROVIDER=' "$SHARED/.env" | cut -d= -f2 || true)"; PROVIDER="${PROVIDER:-simulateur}"
ok "Mode de paiement : $PROVIDER"

# --------------------------------------------------------- 4. Nouvelle version
step "Installation de la nouvelle version"
REL="$BASE/releases/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$REL"
tar -xzf "$ARCHIVE" -C "$REL"
rm -f "$ARCHIVE"
ln -sfn "$SHARED/.env" "$REL/.env"
cd "$REL"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R root:root "$REL"
PREV="$(readlink -f "$BASE/current" 2>/dev/null || true)"
ln -sfn "$REL" "$BASE/current"
ok "Version $(basename "$REL") installée"

# --------------------------------------------------------------- 5. systemd
step "Service systemd"
cat > /etc/systemd/system/$APP.service <<EOF
[Unit]
Description=PaiementQR
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$BASE/current
ExecStart=/usr/bin/node src/server.js
Environment=NODE_ENV=production
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=15
# Durcissement
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$APP" >/dev/null 2>&1

# ------------------------------------------------------------------ 6. nginx
step "nginx (proxy vers le port $PORT)"
CANDS=("$DOMAIN")
[ "$AUTO" = 1 ] && CANDS+=("${DOMAIN%.sslip.io}.nip.io")
SITE=/etc/nginx/sites-available/$APP
# Réécrit toujours une config HTTP propre ; certbot y rajoute le HTTPS ensuite.
cat > "$SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${CANDS[*]};
    client_max_body_size 1m;

    location = /__ping { default_type text/plain; return 200 "ok"; }

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
EOF
ln -sfn "$SITE" /etc/nginx/sites-enabled/$APP
rm -f /etc/nginx/sites-enabled/default
nginx -t -q
systemctl reload nginx || systemctl restart nginx

# Pare-feu Ubuntu (ufw) : s'il est actif, on ouvre SSH, 80 et 443.
if ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ok "Pare-feu ufw : ports 22, 80, 443 ouverts"
fi

# ------------------------------------------------------------------- 7. HTTPS
step "Certificat HTTPS (Let's Encrypt)"
TOKEN="$(curl -s -m 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)"
PUBIP="$(curl -s -m 3 -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4 || true)"
[ -n "$PUBIP" ] || PUBIP="$(curl -s -m 5 https://checkip.amazonaws.com || true)"
ok "IP publique de ce serveur : ${PUBIP:-inconnue}"

FINAL=""; HTTPS_OK=0
code() { curl -s -m 8 -o /dev/null -w '%{http_code}' "$1" || true; }

for D in "${CANDS[@]}"; do
  RES="$(getent ahostsv4 "$D" | awk 'NR==1{print $1}' || true)"
  if [ -n "$PUBIP" ] && [ "$RES" != "$PUBIP" ]; then
    warn "$D pointe vers ${RES:-rien}, pas vers $PUBIP : vérifie SERVER_IP / DOMAIN dans deploy.conf"
    continue
  fi
  if [ "$(code "http://$D/__ping")" != 200 ]; then
    warn "Le port 80 n'est pas joignable depuis Internet. Let's Encrypt ne peut pas valider."
    warn "=> Console AWS > EC2 > Instances > ton instance > onglet Sécurité > clique le Security Group"
    warn "   > Modifier les règles entrantes > Ajouter : HTTP (80) et HTTPS (443), source 0.0.0.0/0"
    break
  fi
  if [ -d "/etc/letsencrypt/live/$D" ] && \
     certbot install --nginx --cert-name "$D" -d "$D" --redirect --non-interactive >/tmp/certbot.log 2>&1; then
    FINAL="$D"; HTTPS_OK=1; ok "Certificat existant réinstallé pour $D"; break
  fi
  if [ -n "$EMAIL" ]; then MAIL=(-m "$EMAIL"); else MAIL=(--register-unsafely-without-email); fi
  if certbot --nginx -d "$D" --non-interactive --agree-tos "${MAIL[@]}" --redirect >/tmp/certbot.log 2>&1; then
    FINAL="$D"; HTTPS_OK=1; ok "Certificat obtenu pour $D"; break
  fi
  warn "Let's Encrypt a refusé $D :"
  grep -E 'Detail|Error|error|limit' /tmp/certbot.log | tail -n 4 | sed 's/^/      /' || true
done
nginx -t -q && systemctl reload nginx

if [ "$HTTPS_OK" = 1 ] && [ "$(code "https://$FINAL/__ping")" != 200 ]; then
  warn "Certificat OK, mais le port 443 semble fermé : ajoute HTTPS (443) dans le Security Group."
fi

if [ "$HTTPS_OK" = 1 ]; then
  setenv PUBLIC_URL "https://$FINAL"
elif [ "$PROVIDER" = cinetpay ]; then
  FINAL="$DOMAIN"; setenv PUBLIC_URL "https://$FINAL"   # CinetPay exige https : on ne rétrograde pas
else
  FINAL="$DOMAIN"; setenv PUBLIC_URL "http://$FINAL"; setenv TRUST_PROXY 0
fi
ok "PUBLIC_URL=$(grep '^PUBLIC_URL=' "$SHARED/.env" | cut -d= -f2)"

# --------------------------------------------- 8. Démarrage + vérification
step "Démarrage de l'application"
systemctl restart "$APP"
healthy=0
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done

if [ "$healthy" != 1 ]; then
  warn "L'application ne répond pas. Derniers journaux :"
  journalctl -u "$APP" -n 25 --no-pager || true
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then
    warn "Retour automatique à la version précédente : $(basename "$PREV")"
    ln -sfn "$PREV" "$BASE/current"
    systemctl restart "$APP"
  fi
  exit 1
fi
ok "Application en ligne : $(curl -fsS "http://127.0.0.1:$PORT/health")"

# Garde les 5 dernières versions
ls -1dt "$BASE"/releases/* | tail -n +6 | xargs -r rm -rf

echo
if [ "$HTTPS_OK" = 1 ]; then
  printf '\033[1;32m✔ Déployé : https://%s\033[0m\n' "$FINAL"
else
  printf '\033[1;33m✔ Déployé en HTTP seulement : http://%s  (HTTPS à corriger, voir plus haut)\033[0m\n' "$FINAL"
  exit 2
fi
