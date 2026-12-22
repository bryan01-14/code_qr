/**
 * OPÉRATEUR SIMULÉ (aucun argent réel).
 *
 * Il se comporte comme une passerelle de paiement :
 *   1. createCheckout() ouvre une session et renvoie une page de validation ;
 *   2. l'acheteur valide avec un code PIN sur la page de l'opérateur ;
 *   3. l'opérateur prévient notre serveur par un webhook signé (HMAC) ;
 *   4. notre serveur revérifie le statut avec verify() avant de valider.
 *
 * Pour passer en réel : écrire un fichier voisin (ex. wave.js, cinetpay.js) qui
 * expose les mêmes fonctions createCheckout / verify / cancel, et le brancher
 * dans providers/index.js.
 */
const express = require('express');
const config = require('../config');
const { randomId, signWebhook } = require('../security');

const { db } = require('../db');

// Sessions en base : sur Vercel, deux requêtes peuvent arriver sur deux instances différentes.
const getSession = (ref) => db.get('SELECT *, tx_id AS txId FROM sim_sessions WHERE ref = ?', ref);
const finishSession = async (ref, status) =>
  (await db.run("UPDATE sim_sessions SET status = ? WHERE ref = ? AND status = 'pending'", status, ref)).changes > 0;

async function createCheckout({ txId, amount, method, phone, merchant }) {
  const ref = `SIM-${randomId(12)}`;
  await db.run(
    "INSERT INTO sim_sessions (ref, tx_id, amount, method, phone, merchant, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
    ref, txId, amount, method, phone, merchant
  );
  return { ref, checkoutUrl: `/sim/checkout/${ref}` };
}

async function verify(ref) {
  const s = await getSession(ref);
  if (!s) return { status: 'unknown' };
  return { status: s.status, amount: s.amount, clientReference: s.txId };
}

async function cancel(ref) {
  const s = await getSession(ref);
  if (s) await finishSession(ref, 'cancelled');
}

async function sendWebhook(session) {
  const body = JSON.stringify({
    event_id: `evt_${randomId(12)}`,
    type: session.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
    ref: session.ref,
    client_reference: session.txId,
    amount: session.amount,
  });
  const timestamp = String(Date.now());
  try {
    await fetch(`${process.env.VERCEL ? config.publicUrl : `http://127.0.0.1:${config.port}`}/webhooks/payment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Timestamp': timestamp,
        'X-Signature': signWebhook(config.webhookSecret, timestamp, body),
      },
      body,
    });
  } catch (err) {
    // Webhook perdu : le serveur rattrapera en revérifiant le statut (voir payments.js).
    console.error('[simulateur] webhook non livré :', err.message);
  }
}

const router = express.Router();

router.get('/api/session/:ref', async (req, res, next) => {
 try {
  const s = await getSession(req.params.ref);
  if (!s) return res.status(404).json({ error: 'Session de paiement introuvable.' });
  res.json({
    merchant: s.merchant,
    amount: s.amount,
    method: config.methods[s.method],
    phone: s.phone,
    status: s.status,
    returnUrl: `/pay/${s.txId}`,
  });
 } catch (err) {
  next(err);
 }
});

// PIN "0000" = paiement refusé (pour tester l'échec). Tout autre PIN à 4 chiffres = succès.
router.post('/api/session/:ref/confirm', async (req, res, next) => {
 try {
  const s = await getSession(req.params.ref);
  if (!s) return res.status(404).json({ error: 'Session de paiement introuvable.' });
  if (s.status !== 'pending') return res.status(409).json({ error: 'Cette session est déjà terminée.' });
  const pin = String(req.body?.pin || '');
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'Le code PIN doit contenir 4 chiffres.' });

  s.status = pin === '0000' ? 'failed' : 'succeeded';
  if (!(await finishSession(s.ref, s.status))) return res.status(409).json({ error: 'Cette session est déjà terminée.' });
  await sendWebhook(s);
  res.json({ status: s.status, returnUrl: `/pay/${s.txId}` });
 } catch (err) {
  next(err);
 }
});

router.post('/api/session/:ref/cancel', async (req, res, next) => {
 try {
  const s = await getSession(req.params.ref);
  if (!s) return res.status(404).json({ error: 'Session de paiement introuvable.' });
  if (await finishSession(s.ref, 'failed')) {
    s.status = 'failed';
    await sendWebhook(s);
  }
  res.json({ status: s.status, returnUrl: `/pay/${s.txId}` });
 } catch (err) {
  next(err);
 }
});

function mount(app) {
  app.use('/sim', router);
}

module.exports = {
  name: 'simulateur',
  collectsPayerDetails: true, // l'acheteur choisit l'opérateur et saisit son numéro dans notre page
  reuseCheckout: false,
  amountStep: 1,
  createCheckout,
  verify,
  cancel,
  mount,
};
