# Déploie PaiementQR sur l'instance AWS EC2 depuis Windows (PowerShell).
#
#   npm run deploy:win                 -> envoie le code et redémarre l'application
#   npm run deploy:win -- -Env         -> envoie aussi ton fichier .env (clés CinetPay)
#   npm run deploy:win -- -Logs        -> journaux du serveur en direct
#   npm run deploy:win -- -Ssh         -> terminal sur le serveur
#   npm run deploy:win -- -Status      -> état du service
#   npm run deploy:win -- -Check       -> diagnostic CinetPay depuis le serveur
param([switch]$Env, [switch]$Logs, [switch]$Ssh, [switch]$Status, [switch]$Check)
$ErrorActionPreference = 'Stop'
# Affichage correct des accents dans la console Windows
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

# --- Lecture de deploy.conf
$conf = @{}
Get-Content (Join-Path $PSScriptRoot 'deploy.conf') | ForEach-Object {
  if ($_ -match '^\s*([A-Z_]+)=(.*)$') { $conf[$Matches[1]] = $Matches[2].Trim() }
}
$Ip = $conf.SERVER_IP; $User = $conf.SERVER_USER
$Domain = if ($conf.DOMAIN) { $conf.DOMAIN } else { ($Ip -replace '\.', '-') + '.sslip.io' }
$Email = $conf.CERT_EMAIL
$Auto = if ($conf.DOMAIN) { '0' } else { '1' }

foreach ($t in 'ssh', 'scp', 'tar') {
  if (-not (Get-Command $t -ErrorAction SilentlyContinue)) {
    throw "$t introuvable. Active 'Client OpenSSH' dans Paramètres > Applications > Fonctionnalités facultatives."
  }
}

# --- Clé SSH
$name = $conf.SSH_KEY
$cands = @($name, (Join-Path $Root $name), (Join-Path $PSScriptRoot $name),
           (Join-Path $HOME ".ssh\$name"), (Join-Path $HOME "Downloads\$name"), (Join-Path $HOME "Téléchargements\$name"))
$Key = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Key) { throw "Clé $name introuvable. Copie-la à la racine du projet (elle ne sera jamais envoyée)." }
$Key = (Resolve-Path $Key).Path
# OpenSSH refuse une clé lisible par d'autres comptes : on restreint les droits.
icacls $Key /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null

$Target = "$User@$Ip"
$Opts = @('-i', $Key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=20')

function Invoke-Native([string]$exe, [string[]]$a) {
  & $exe @a
  if ($LASTEXITCODE -ne 0) { throw "$exe a échoué (code $LASTEXITCODE)" }
}

$CheckCmd = @'
echo '== Configuration'; sudo grep -E '^(PAYMENT_PROVIDER|PUBLIC_URL)=' /opt/paiement-qr/shared/.env; sudo grep -q '^CINETPAY_API_KEY=sk_' /opt/paiement-qr/shared/.env && echo 'CINETPAY_API_KEY=present' || echo 'CINETPAY_API_KEY=ABSENTE'; echo; echo '== IP publique du serveur (a autoriser chez CinetPay)'; curl -s -m 5 https://checkip.amazonaws.com; echo; echo '== Test de connexion CinetPay depuis le serveur'; cd /opt/paiement-qr/current && sudo -u paiementqr node test/check-cinetpay.js 2>/dev/null; echo; echo '== Dernieres erreurs de paiement'; sudo journalctl -u paiement-qr --no-pager -n 400 | grep -E 'paiement\]|CinetPay' | tail -n 8
'@
if ($Check)  { & ssh @Opts $Target $CheckCmd; exit }
if ($Logs)   { & ssh @Opts $Target 'sudo journalctl -u paiement-qr -f -n 50'; exit }
if ($Ssh)    { & ssh @Opts $Target; exit }
if ($Status) { & ssh @Opts $Target 'systemctl --no-pager status paiement-qr | head -n 12; curl -s localhost:3000/health; echo'; exit }

Write-Host "==> Connexion à $Target" -ForegroundColor Yellow
& ssh @Opts $Target 'echo "    connecté à $(hostname)"'
if ($LASTEXITCODE -ne 0) { throw "Connexion SSH impossible : instance démarrée ? port 22 ouvert dans le Security Group ? bonne clé ?" }

$SendEnv = [bool]$Env
# Pas de .env sur ce PC : on le crée en posant les questions.
if (-not (Test-Path '.env')) {
  Write-Host "Aucun fichier .env dans ce dossier (il contient tes clés CinetPay)." -ForegroundColor Yellow
  $r = Read-Host "Le créer maintenant pour encaisser de vrais paiements ? (O/N)"
  if ($r -match '^[oOyY]') {
    do { $k = (Read-Host "Clé API CinetPay (commence par sk_live_ ou sk_test_)").Trim() } until ($k -match '^sk_(live|test)_')
    $sec = Read-Host "Mot de passe API CinetPay" -AsSecureString
    $pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
    $mail = (Read-Host "E-mail de contact (Entrée pour ignorer)").Trim()
    $lines = @('PAYMENT_PROVIDER=cinetpay', "CINETPAY_API_KEY=$k", "CINETPAY_API_PASSWORD=$pw", 'QR_TTL_MINUTES=10', 'MIN_AMOUNT=100', 'MAX_AMOUNT=1000000')
    if ($mail) { $lines += "CINETPAY_CLIENT_EMAIL=$mail" }
    [IO.File]::WriteAllText((Join-Path $Root '.env'), (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
    Write-Host "    .env créé (il reste sur ton PC et sur le serveur uniquement)"
    $SendEnv = $true
  } else {
    Write-Host "    OK : le serveur restera en mode simulation." 
  }
}
if (-not $SendEnv -and (Test-Path '.env')) {
  & ssh @Opts $Target 'sudo test -f /opt/paiement-qr/shared/.env'
  if ($LASTEXITCODE -ne 0) { $SendEnv = $true }   # premier déploiement
}

Write-Host "==> Préparation de l'archive" -ForegroundColor Yellow
$Stamp = Get-Date -Format 'yyyyMMddHHmmss'
$Archive = Join-Path $env:TEMP "paiement-qr-$Stamp.tgz"
Invoke-Native 'tar' @('-czf', $Archive, '--exclude=node_modules', '--exclude=.env', '--exclude=*.sqlite*',
  '--exclude=*.pem', 'package.json', 'package-lock.json', 'src', 'public', 'test', 'README.md')
Write-Host ("    {0:N0} Ko" -f ((Get-Item $Archive).Length / 1KB))

Write-Host "==> Envoi vers le serveur" -ForegroundColor Yellow
Invoke-Native 'scp' ($Opts + @('-q', $Archive, (Join-Path $PSScriptRoot 'remote-install.sh'), "${Target}:/tmp/"))
if ($SendEnv) {
  if (-not (Test-Path '.env')) { throw 'Pas de fichier .env local.' }
  Invoke-Native 'scp' ($Opts + @('-q', '.env', "${Target}:/tmp/paiement-qr.env"))
  Write-Host '    .env envoyé'
}
Remove-Item $Archive

Write-Host "==> Installation sur le serveur" -ForegroundColor Yellow
$ArchiveName = Split-Path $Archive -Leaf
$remote = "sed -i 's/\r`$//' /tmp/remote-install.sh && sudo bash /tmp/remote-install.sh /tmp/$ArchiveName '$Domain' '$Email' '$Auto'"
& ssh -t @Opts $Target $remote
exit $LASTEXITCODE
