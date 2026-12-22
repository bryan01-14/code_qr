const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Charge le fichier .env s'il existe (fonction intégrée à Node, pas de dépendance).
try {
  process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
  /* pas de .env : on garde les valeurs par défaut */
}

function localIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

const port = Number(process.env.PORT) || 3000;

// Sur Vercel, l'adresse de production est fournie automatiquement si PUBLIC_URL est absente.
const vercelUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
const publicUrl = (process.env.PUBLIC_URL || (vercelUrl ? `https://${vercelUrl}` : `http://${localIp()}:${port}`))
  .trim()
  .replace(/\/+$/, '');

if (process.env.VERCEL) {
  const missing = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN'].filter((k) => !process.env[k]);
  if ((process.env.PAYMENT_PROVIDER || 'simulateur').toLowerCase() !== 'cinetpay' && !process.env.WEBHOOK_SECRET) {
    missing.push('WEBHOOK_SECRET');
  }
  if (missing.length) throw new Error('Variables manquantes dans Vercel : ' + missing.join(', '));
}

const dbFile = path.resolve(__dirname, '..', process.env.DB_FILE || 'data.sqlite');

// Catalogue : PRODUCTS=Skin:10000,Film:15000  (nom:prix en FCFA, séparés par des virgules)
function parseProducts(text) {
  const list = [];
  for (const part of String(text).split(',')) {
    const m = part.trim().match(/^(.{1,40}?)\s*:\s*(\d{1,7})$/);
    if (!m) continue;
    const name = m[1].trim();
    const id = name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (id && !list.some((p) => p.id === id)) list.push({ id, name, price: Number(m[2]) });
  }
  return list;
}

module.exports = {
  port,
  publicUrl,
  // Secret des webhooks : jamais de valeur par défaut connue.
  webhookSecret: process.env.WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex'),
  qrTtlMs: (Number(process.env.QR_TTL_MINUTES) || 10) * 60 * 1000,
  minAmount: Number(process.env.MIN_AMOUNT) || 100,
  maxAmount: Number(process.env.MAX_AMOUNT) || 1000000,
  products: parseProducts(process.env.PRODUCTS || 'Skin:10000,Film:15000'),
  maxQuantity: Number(process.env.MAX_QUANTITY) || 999,
  provider: (process.env.PAYMENT_PROVIDER || 'simulateur').toLowerCase(),
  cinetpay: {
    apiKey: (process.env.CINETPAY_API_KEY || '').trim(),
    apiPassword: (process.env.CINETPAY_API_PASSWORD || '').trim(),
    // sk_live_ -> production, sk_test_ -> bac à sable (choix automatique, comme le SDK officiel).
    baseUrl: (
      process.env.CINETPAY_BASE_URL ||
      ((process.env.CINETPAY_API_KEY || '').trim().startsWith('sk_test_') ? 'https://api.cinetpay.net' : 'https://api.cinetpay.co')
    ).replace(/\/+$/, ''),
    // CinetPay exige un e-mail client ; l'acheteur n'en saisit pas, on envoie celui-ci.
    clientEmail: process.env.CINETPAY_CLIENT_EMAIL || 'client@paiement-qr.ci',
  },
  // Nombre de proxys devant l'application. Par défaut 1 dès que l'adresse publique est en https.
  trustProxy:
    process.env.TRUST_PROXY !== undefined
      ? Number(process.env.TRUST_PROXY) || false
      : publicUrl.startsWith('https://')
        ? 1
        : false,
  db: {
    url: process.env.TURSO_DATABASE_URL || `file:${dbFile}`,
    authToken: process.env.TURSO_AUTH_TOKEN,
  },
  sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
  methods: {
    wave: 'Wave',
    orange: 'Orange Money',
    mtn: 'MTN MoMo',
    moov: 'Moov Money',
  },
};
