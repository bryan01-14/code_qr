/**
 * Test du branchement CinetPay (API v1) SANS compte ni argent : npm run test:cinetpay
 *
 * Lance un faux serveur CinetPay qui imite l'API v1 (oauth/login, payment, statut,
 * notification avec notify_token), démarre l'application face à lui et déroule
 * un paiement refusé, un paiement accepté et une notification perdue.
 * Il ne remplace pas un essai réel avec votre compte.
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const MOCK_PORT = 4010;
const APP_PORT = 3055;
const APP = `http://127.0.0.1:${APP_PORT}`;
const KEYS = { key: 'sk_test_cle_de_test', password: 'mdp-test' };
const DB = path.join(__dirname, 'cinetpay-test.sqlite');

// ---------- Faux CinetPay v1 ----------
const txs = new Map();
const TOKEN = 'jwt-de-test';
let created = 0;
let logins = 0;

const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && req.url === '/v1/oauth/login') {
      logins += 1;
      if (body.api_key !== KEYS.key || body.api_password !== KEYS.password) {
        return send(401, { code: 1005, status: 'INVALID_CREDENTIALS', description: 'Identifiants invalides' });
      }
      return send(200, { code: 200, status: 'OK', access_token: TOKEN });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: 1002, status: 'INVALID_TOKEN' });

    if (req.method === 'POST' && req.url === '/v1/payment') {
      for (const f of ['merchant_transaction_id', 'amount', 'currency', 'designation', 'client_email', 'client_first_name', 'client_last_name', 'success_url', 'failed_url', 'notify_url', 'channel']) {
        if (body[f] === undefined || body[f] === '') return send(400, { code: 1004, status: 'INVALID_PARAMS', description: `champ manquant : ${f}` });
      }
      if (body.merchant_transaction_id.length > 30 || body.amount < 100) return send(400, { code: 1004, status: 'INVALID_PARAMS', description: 'paramètre invalide' });
      created += 1;
      const notify_token = crypto.randomBytes(16).toString('hex');
      txs.set(body.merchant_transaction_id, { ...body, notify_token, status: 'INITIATED' });
      return send(200, {
        code: 200, status: 'OK', payment_token: 'pt', notify_token, transaction_id: 'CP' + created,
        merchant_transaction_id: body.merchant_transaction_id,
        payment_url: `http://127.0.0.1:${MOCK_PORT}/guichet/${body.merchant_transaction_id}`,
        details: { code: 2001, status: 'INITIATED', must_be_redirected: true },
      });
    }
    const m = req.url.match(/^\/v1\/payment\/(.+)$/);
    if (req.method === 'GET' && m) {
      const t = txs.get(decodeURIComponent(m[1]));
      if (!t) return send(404, { code: 404, status: 'NOT_FOUND', description: 'introuvable' });
      const code = { SUCCESS: 100, FAILED: 2010, INITIATED: 2001 }[t.status];
      return send(200, { code, status: t.status, merchant_transaction_id: t.merchant_transaction_id, transaction_id: 'CPx', payment_method: 'WAVE_CI', user: { name: 'Test', email: '', phone_number: '+2250701020304' } });
    }
    send(404, { code: 404, status: 'NOT_FOUND' });
  });
});

/** Le client a payé (ou refusé) sur la page CinetPay : CinetPay notifie le marchand. */
async function finish(ref, status, { badToken = false } = {}) {
  const t = txs.get(ref);
  if (!badToken) t.status = status;
  const res = await fetch(t.notify_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notify_token: badToken ? 'faux-jeton' : t.notify_token, merchant_transaction_id: ref, transaction_id: 'CPx' }),
  });
  return res.status;
}

// ---------- Appels à l'application ----------
let cookie = '';
let failures = 0;
async function call(p, body) {
  const res = await fetch(APP + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => null) };
}
const check = (label, ok) => {
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${label}`);
  if (!ok) failures += 1;
};
const refOf = (url) => url.split('/').pop();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startApp(password) {
  return spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env, PORT: APP_PORT, DB_FILE: DB, PUBLIC_URL: APP, PAYMENT_PROVIDER: 'cinetpay', TEST_ALLOW_LOCAL_URL: '1',
      CINETPAY_API_KEY: KEYS.key, CINETPAY_API_PASSWORD: password,
      CINETPAY_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitUp() {
  for (let i = 0; i < 40; i++) {
    if (await fetch(APP).then(() => true, () => false)) return;
    await sleep(150);
  }
}

(async () => {
  for (const f of [DB, DB + '-wal', DB + '-shm']) fs.rmSync(f, { force: true });
  await new Promise((r) => mock.listen(MOCK_PORT, r));

  // 1. Mauvais mot de passe : le démarrage doit le signaler clairement.
  let app = startApp('mauvais');
  let out = '';
  app.stdout.on('data', (d) => (out += d));
  await waitUp();
  await sleep(500);
  check('mauvais mot de passe signalé au démarrage', /connexion IMPOSSIBLE.*1005/.test(out));
  app.kill();
  await sleep(300);

  // 2. Bons identifiants : parcours complet.
  app = startApp(KEYS.password);
  out = '';
  app.stdout.on('data', (d) => (out += d));
  try {
    await waitUp();
    await sleep(400);
    check('connexion CinetPay réussie au démarrage', /connexion réussie/.test(out));

    await call('/api/auth/register', { name: 'Boutique Test', phone: '0700000001', pin: '1234' });
    let r = await call('/api/sales', { productId: 'skin', quantity: 1 });
    const id = r.data.id;
    r = await call(`/api/pay/${id}`);
    check("page acheteur : opérateur choisi chez CinetPay", r.data.collect === false);

    r = await call(`/api/pay/${id}/initiate`, {});
    check('création du paiement (POST /v1/payment)', r.status === 200 && r.data.checkoutUrl.includes('/guichet/'));
    const ref1 = refOf(r.data.checkoutUrl);
    const sent = txs.get(ref1);
    check('montant, devise et adresses de retour transmis', sent.amount === 10000 && sent.currency === 'XOF' && sent.success_url === `${APP}/pay/${id}` && sent.notify_url === `${APP}/webhooks/cinetpay`);

    r = await call(`/api/pay/${id}/initiate`, {});
    check('second appui sur Payer : même page, pas de doublon', refOf(r.data.checkoutUrl) === ref1 && created === 1);

    check('notification avec faux jeton rejetée (401)', (await finish(ref1, 'SUCCESS', { badToken: true })) === 401);
    r = await call(`/api/pay/${id}`);
    check('la vente reste en cours après la fausse notification', r.data.status === 'processing');

    check('notification de refus acceptée (200)', (await finish(ref1, 'FAILED')) === 200);
    r = await call(`/api/pay/${id}`);
    check('paiement refusé -> statut "failed"', r.data.status === 'failed');

    r = await call(`/api/pay/${id}/initiate`, {});
    const ref2 = refOf(r.data.checkoutUrl);
    check('nouvel essai : nouvelle référence CinetPay', ref2 !== ref1);
    await finish(ref2, 'SUCCESS');
    await finish(ref2, 'SUCCESS'); // CinetPay peut notifier plusieurs fois
    r = await call(`/api/pay/${id}`);
    check('paiement réussi -> "paid", opérateur lu chez CinetPay', r.data.status === 'paid' && r.data.method === 'Wave');

    r = await call('/api/sales', { productId: 'film', quantity: 1 });
    const id2 = r.data.id;
    r = await call(`/api/pay/${id2}/initiate`, {});
    txs.get(refOf(r.data.checkoutUrl)).status = 'SUCCESS'; // payé, mais notification perdue
    await sleep(5200);
    r = await call(`/api/pay/${id2}`);
    check('notification perdue : paiement rattrapé par vérification', r.data.status === 'paid');

    r = await call('/api/sales');
    check('total du jour = 25 000 FCFA, 2 ventes', r.data.today.total === 25000 && r.data.today.count === 2);
    check("un seul jeton d'accès demandé (mis en cache)", logins === 2);
  } finally {
    app.kill();
    mock.close();
    await sleep(200);
    for (const f of [DB, DB + '-wal', DB + '-shm']) fs.rmSync(f, { force: true });
  }
  console.log(failures ? `\n${failures} vérification(s) en échec.` : '\nBranchement CinetPay v1 : tout fonctionne face au faux serveur.');
  process.exit(failures ? 1 : 0);
})();
