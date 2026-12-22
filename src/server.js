const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js 22.13 ou plus récent est requis (version actuelle : ${process.versions.node}).`);
  process.exit(1);
}

// Comme l'option forceIPv4 du SDK officiel : évite les soucis IPv6 avec l'API CinetPay.
require('dns').setDefaultResultOrder('ipv4first');

const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');

const config = require('./config');
const { db, audit, ready } = require('./db');
const provider = require('./providers');
const payments = require('./payments');
const sec = require('./security');

const app = express();
app.disable('x-powered-by');
// Derrière l'hébergeur (Render, Railway, Nginx…) : nécessaire pour la vraie IP client
// (limitation des tentatives) et pour savoir que la connexion est en https.
if (config.trustProxy) app.set('trust proxy', config.trustProxy);

// ---------- Contrôles de démarrage en mode réel ----------
if (provider.name !== 'simulateur' && process.env.TEST_ALLOW_LOCAL_URL !== '1') {
  const problems = [];
  if (!/^https:\/\//.test(config.publicUrl) || /^https:\/\/(localhost|127\.|10\.|192\.168\.)/.test(config.publicUrl)) {
    problems.push('PUBLIC_URL doit être une adresse publique en https (ex. https://paiement.mondomaine.ci).');
  }
  if (`${config.publicUrl}/webhooks/cinetpay`.length > 120) {
    problems.push('PUBLIC_URL est trop longue : CinetPay limite les adresses à 120 caractères.');
  }
  if (problems.length) {
    throw new Error('Démarrage refusé en mode réel :\n  - ' + problems.join('\n  - '));
  }
}

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// Lus au démarrage : Vercel inclut ainsi ces pages dans la fonction.
const PAY_PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'pay.html'), 'utf8');
const SIM_PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'sim.html'), 'utf8');
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------- En-têtes de sécurité ----------
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (config.publicUrl.startsWith('https://')) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// ---------- Webhook de l'opérateur simulé (corps brut, nécessaire pour vérifier la signature) ----------
if (provider.name === 'simulateur') app.post(
  '/webhooks/payment',
  express.raw({ type: '*/*', limit: '100kb' }),
  wrap(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const ok = sec.verifyWebhook(config.webhookSecret, req.get('X-Timestamp'), raw, req.get('X-Signature'));
    if (!ok) {
      await audit('webhook', 'webhook.signature_invalide', null, { ip: req.ip });
      return res.status(401).json({ error: 'Signature invalide.' });
    }

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return res.status(400).json({ error: 'Corps invalide.' });
    }
    if (!event.event_id || !event.ref || !event.client_reference) {
      return res.status(400).json({ error: 'Événement incomplet.' });
    }

    // Idempotence : un événement déjà reçu n'est pas retraité.
    const first = await db.run('INSERT OR IGNORE INTO webhook_events (event_id, received_at) VALUES (?, ?)', String(event.event_id), Date.now());
    if (!first.changes) return res.json({ received: true, duplicate: true });

    const result = await payments.settle(String(event.client_reference), String(event.ref), 'webhook');
    res.json({ received: true, result });
  })
);

app.use(express.json({ limit: '20kb' }));

// ---------- Limitation des appels ----------
const apiLimiter = sec.rateLimiter(300, 60 * 1000);
const loginLimiter = sec.sharedRateLimiter(db, 'login', 5, 15 * 60 * 1000);
const payLimiter = sec.sharedRateLimiter(db, 'pay', 10, 60 * 1000);
const registerLimiter = sec.sharedRateLimiter(db, 'register', 20, 15 * 60 * 1000);

app.use(['/api', '/sim/api'], (req, res, next) => {
  if (!apiLimiter.allow(req.ip)) return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans un instant.' });
  next();
});

// ---------- Sessions vendeur (cookie HttpOnly) ----------
const secureCookie = config.publicUrl.startsWith('https://');

async function setSession(res, vendorId) {
  const token = sec.randomId(32);
  await db.run('INSERT INTO sessions (token_hash, vendor_id, expires_at) VALUES (?, ?, ?)', 
    sec.sha256(token),
    vendorId,
    Date.now() + config.sessionTtlMs
  );
  res.cookie('sid', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie,
    maxAge: config.sessionTtlMs,
  });
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

async function currentVendor(req) {
  const token = readCookie(req, 'sid');
  if (!token) return null;
  return (
    (await db.get(`SELECT v.id, v.name, v.phone FROM sessions s JOIN vendors v ON v.id = s.vendor_id
         WHERE s.token_hash = ? AND s.expires_at > ?`, sec.sha256(token), Date.now())) || null
  );
}

async function requireVendor(req, res, next) {
  try {
    req.vendor = await currentVendor(req);
  } catch (err) {
    return next(err);
  }
  if (!req.vendor) return res.status(401).json({ error: 'Connexion requise.' });
  next();
}

// ---------- Compte vendeur ----------
app.post('/api/auth/register', wrap(async (req, res) => {
  if (!(await registerLimiter.allow(req.ip))) return res.status(429).json({ error: 'Trop de tentatives. Réessayez plus tard.' });
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const phone = sec.normalizePhone(req.body?.phone);
  const pin = String(req.body?.pin || '');
  if (name.length < 2) return res.status(400).json({ error: 'Indiquez le nom de la boutique.' });
  if (!phone) return res.status(400).json({ error: 'Numéro invalide (10 chiffres, commençant par 01, 05 ou 07).' });
  if (!/^\d{4,6}$/.test(pin)) return res.status(400).json({ error: 'Le code PIN doit contenir 4 à 6 chiffres.' });
  if (await db.get('SELECT 1 FROM vendors WHERE phone = ?', phone)) {
    return res.status(409).json({ error: 'Un compte existe déjà avec ce numéro.' });
  }
  const r = await db.run('INSERT INTO vendors (name, phone, pin_hash, created_at) VALUES (?, ?, ?, ?)', name, phone, sec.hashPin(pin), Date.now());
  const id = Number(r.lastInsertRowid);
  await audit(`vendeur:${id}`, 'compte.cree');
  await setSession(res, id);
  res.status(201).json({ name, phone });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const phone = sec.normalizePhone(req.body?.phone);
  const pin = String(req.body?.pin || '');
  const key = `login:${phone || req.ip}`;
  if (!(await loginLimiter.allow(key))) return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans 15 minutes.' });
  const vendor = phone && await db.get('SELECT * FROM vendors WHERE phone = ?', phone);
  if (!vendor || !sec.verifyPin(pin, vendor.pin_hash)) {
    return res.status(401).json({ error: 'Numéro ou code PIN incorrect.' });
  }
  await loginLimiter.clear(key);
  await setSession(res, vendor.id);
  res.json({ name: vendor.name, phone: vendor.phone });
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  const token = readCookie(req, 'sid');
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', sec.sha256(token));
  res.clearCookie('sid');
  res.json({ ok: true });
}));

app.get('/api/me', requireVendor, wrap(async (req, res) => {
  res.json({
    name: req.vendor.name,
    phone: req.vendor.phone,
    limits: { min: config.minAmount, max: config.maxAmount, maxQuantity: config.maxQuantity },
    products: config.products,
  });
}));

// ---------- Ventes (vendeur) ----------
const saleView = (tx) => ({
  id: tx.id,
  product: tx.product,
  amount: tx.amount,
  status: tx.status,
  method: tx.method ? config.methods[tx.method] || tx.method : null,
  payerPhone: sec.maskPhone(tx.payer_phone),
  createdAt: tx.created_at,
  expiresAt: tx.expires_at,
  paidAt: tx.paid_at,
  payUrl: `${config.publicUrl}/pay/${tx.id}`,
});

app.post('/api/sales', requireVendor, wrap(async (req, res) => {
  // Le prix vient TOUJOURS du catalogue du serveur : le téléphone n'envoie que le produit et la quantité.
  const item = config.products.find((p) => p.id === String(req.body?.productId || ''));
  if (!item) return res.status(400).json({ error: 'Choisissez un produit.' });
  const quantity = Number(req.body?.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > config.maxQuantity) {
    return res.status(400).json({ error: `La quantité doit être entre 1 et ${config.maxQuantity}.` });
  }
  const amount = item.price * quantity;
  if (amount < config.minAmount || amount > config.maxAmount) {
    return res.status(400).json({
      error: `Le total doit être entre ${config.minAmount} et ${config.maxAmount} FCFA (actuellement ${amount} FCFA).`,
    });
  }
  if (amount % provider.amountStep !== 0) {
    return res.status(400).json({ error: `Le montant doit être un multiple de ${provider.amountStep} FCFA.` });
  }
  const product = `${item.name} × ${quantity}`;
  res.status(201).json(saleView(await payments.createSale(req.vendor.id, product, amount)));
}));

app.get(
  '/api/sales',
  requireVendor,
  wrap(async (req, res) => {
    const ids = await db.all('SELECT id FROM transactions WHERE vendor_id = ? ORDER BY created_at DESC LIMIT 30', req.vendor.id);
    const sales = [];
    for (const { id } of ids) sales.push(saleView(await payments.loadTxWithCheck(id)));

    const startOfDay = new Date().setHours(0, 0, 0, 0);
    const today = await db.get(`SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
         FROM transactions WHERE vendor_id = ? AND status = 'paid' AND paid_at >= ?`, req.vendor.id, startOfDay);
    res.json({ sales, today });
  })
);

// Le QR ne contient qu'un lien avec l'identifiant de la vente : ni montant, ni vendeur.
app.get(
  '/api/sales/:id/qr.svg',
  requireVendor,
  wrap(async (req, res) => {
    const tx = await payments.loadTx(req.params.id);
    if (!tx || tx.vendor_id !== req.vendor.id) return res.status(404).end();
    const svg = await QRCode.toString(`${config.publicUrl}/pay/${tx.id}`, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
    });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  })
);

// ---------- Paiement (acheteur, sans compte) ----------
app.get(
  '/api/pay/:id',
  wrap(async (req, res) => {
    const tx = await payments.loadTxWithCheck(req.params.id);
    if (!tx) return res.status(404).json({ error: 'Vente introuvable. Vérifiez le QR code.' });
    res.json({
      id: tx.id,
      receiptNo: `R-${tx.id.slice(0, 8).toUpperCase()}`,
      vendor: tx.vendor_name,
      product: tx.product,
      amount: tx.amount,
      status: tx.status,
      method: tx.method ? config.methods[tx.method] || tx.method : null,
      payerPhone: sec.maskPhone(tx.payer_phone),
      createdAt: tx.created_at,
      expiresAt: tx.expires_at,
      paidAt: tx.paid_at,
      methods: config.methods,
      collect: provider.collectsPayerDetails,
    });
  })
);

app.post(
  '/api/pay/:id/initiate',
  wrap(async (req, res) => {
    if (!(await payLimiter.allow(`pay:${req.ip}`))) return res.status(429).json({ error: 'Trop de tentatives. Patientez une minute.' });
    let method = null;
    let phone = null;
    if (provider.collectsPayerDetails) {
      method = String(req.body?.method || '');
      phone = sec.normalizePhone(req.body?.phone);
      if (!Object.hasOwn(config.methods, method)) return res.status(400).json({ error: 'Choisissez un moyen de paiement.' });
      if (!phone) return res.status(400).json({ error: 'Numéro invalide (10 chiffres, commençant par 01, 05 ou 07).' });
    }

    const result = await payments.initiate(req.params.id, method, phone);
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.json({ checkoutUrl: result.checkoutUrl });
  })
);

// ---------- Routes propres à la passerelle (pages du simulateur, ou notification CinetPay) ----------
provider.mount(app, { settleByRef: payments.settleByRef, getNotifyToken: payments.getNotifyToken, audit });

// ---------- Contrôle de santé (utilisé par l'hébergeur) ----------
app.get('/health', wrap(async (req, res) => {
  await ready();
  await db.get('SELECT 1');
  res.json({ ok: true, provider: provider.name });
}));

// ---------- Pages ----------
app.use('/fonts', express.static(require('path').join(PUBLIC_DIR, 'fonts'), { maxAge: '30d', immutable: true }));
app.use(express.static(PUBLIC_DIR, { index: false }));
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
// GET : scan du QR. POST : certaines passerelles ramènent l'acheteur ici avec un POST.
app.all('/pay/:id', (req, res) => res.type('html').send(PAY_PAGE));
app.get('/sim/checkout/:ref', (req, res) => res.type('html').send(SIM_PAGE));

app.use((req, res) => res.status(404).json({ error: 'Page introuvable.' }));
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Requête invalide.' });
  console.error(err);
  res.status(500).json({ error: 'Erreur du serveur. Réessayez.' });
});

// Vercel importe l'application ; sur un PC ou un serveur classique, on écoute un port.
module.exports = app;

if (require.main === module) {
  const server = app.listen(config.port, () => {
    console.log('');
    console.log('  Paiement QR - MVP (opérateur : ' + provider.name + ')');
    console.log('  ---------------------------------------------');
    console.log(`  Espace vendeur (sur ce PC) : http://localhost:${config.port}`);
    console.log(`  Adresse dans les QR codes  : ${config.publicUrl}`);
    if (provider.checkConnection) {
      provider
        .checkConnection()
        .then(() => console.log('  CinetPay : connexion réussie.'))
        .catch((err) => console.log('  CinetPay : connexion IMPOSSIBLE -> ' + err.message + (err.cause ? ` (${err.cause.code || err.cause.message})` : '')));
    }
    if (provider.name === 'simulateur') {
      console.log('  Mode SIMULATION : aucun argent réel. Le téléphone doit être sur le même Wi-Fi que ce PC.');
    } else {
      console.log('  Mode RÉEL : les paiements débitent de vrais comptes.');
      if (!/^https:\/\/(?!localhost|127\.|192\.168\.|10\.)/.test(config.publicUrl)) {
        console.log('  ATTENTION : PUBLIC_URL doit être une adresse publique en https, sinon');
        console.log('  la passerelle ne pourra ni vous notifier ni ramener l\'acheteur.');
      }
    }
    console.log('');
  });

  // Arrêt propre (redéploiement de l'hébergeur) : on termine les requêtes puis on ferme la base.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 8000).unref();
    });
  }
}
