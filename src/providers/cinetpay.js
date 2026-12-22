/**
 * PASSERELLE RÉELLE : CinetPay, nouvelle API v1 (clés sk_live_ / sk_test_).
 * Points d'entrée repris du SDK officiel « cinetpay-js » (github.com/cinetpay/cinetpay-js) :
 *   POST /v1/oauth/login        -> jeton d'accès (valable environ 24 h)
 *   POST /v1/payment            -> création du paiement, renvoie payment_url et notify_token
 *   GET  /v1/payment/{référence} -> statut (SUCCESS, FAILED, EXPIRED, INITIATED, PENDING…)
 * Notification : CinetPay envoie en POST JSON { notify_token, merchant_transaction_id, transaction_id }.
 *
 * Règle de sécurité : on ne croit jamais la notification seule. On vérifie que son
 * notify_token est celui reçu à la création, puis on redemande le statut à CinetPay.
 */
const crypto = require('crypto');
const express = require('express');
const config = require('../config');

const { apiKey, apiPassword, baseUrl, clientEmail } = config.cinetpay;

const METHOD_LABELS = {
  OM_CI: 'Orange Money',
  MTN_CI: 'MTN MoMo',
  MOOV_CI: 'Moov Money',
  WAVE_CI: 'Wave',
};

class CinetPayError extends Error {
  constructor(data, httpStatus) {
    super(`CinetPay : ${data?.code ?? httpStatus} ${data?.status || ''} ${data?.description || data?.message || ''}`.trim());
    this.code = data?.code;
    this.status = data?.status;
  }
}

async function request(method, path, body, token) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'paiement-qr/0.3',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  // Codes "normaux" de l'API : 200 OK, 100 SUCCESS, 2001 INITIATED, 2002 PENDING.
  const okCodes = [undefined, 200, 100, 2001, 2002, 2003, 2010];
  if (!data || res.status >= 400 || !okCodes.includes(data.code)) throw new CinetPayError(data, res.status);
  return data;
}

// ---------- Jeton d'accès (gardé en mémoire 23 h, renouvelé si refusé) ----------
let token = null;
let tokenExpiresAt = 0;

async function getToken(force = false) {
  if (!force && token && Date.now() < tokenExpiresAt) return token;
  const data = await request('POST', '/v1/oauth/login', { api_key: apiKey, api_password: apiPassword });
  if (!data.access_token) throw new CinetPayError(data, 200);
  token = data.access_token;
  tokenExpiresAt = Date.now() + 23 * 60 * 60 * 1000;
  return token;
}

/** Appel authentifié, avec un nouvel essai si le jeton a expiré (codes 1002 / 1003). */
async function authed(method, path, body) {
  try {
    return await request(method, path, body, await getToken());
  } catch (err) {
    if (err.code === 1002 || err.code === 1003) return request(method, path, body, await getToken(true));
    throw err;
  }
}

const clean = (text, max) => String(text).replace(/[^\p{L}\p{N} .,'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function createCheckout({ txId, amount, merchant, product }) {
  // Référence unique par tentative : 30 caractères maximum chez CinetPay.
  const ref = 'PQ' + crypto.randomBytes(10).toString('hex').toUpperCase();
  const back = `${config.publicUrl}/pay/${txId}`;
  const data = await authed('POST', '/v1/payment', {
    currency: 'XOF',
    merchant_transaction_id: ref,
    amount,
    lang: 'fr',
    designation: clean(`${product} - ${merchant}`, 255) || 'Paiement',
    client_email: clientEmail,
    client_first_name: 'Client',
    client_last_name: clean(merchant, 60).padEnd(2, '.'),
    success_url: back,
    failed_url: back,
    notify_url: `${config.publicUrl}/webhooks/cinetpay`,
    channel: 'PUSH',
  });
  if (!data.payment_url) throw new CinetPayError(data, 200);
  return { ref, checkoutUrl: data.payment_url, notifyToken: data.notify_token || null };
}

// Petit cache pour ne pas interroger CinetPay à chaque rafraîchissement d'écran.
const cache = new Map();
const CACHE_MS = 5000;

async function verify(ref, { force = false } = {}) {
  const hit = cache.get(ref);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.result;

  let data;
  try {
    data = await authed('GET', `/v1/payment/${encodeURIComponent(ref)}`);
  } catch (err) {
    if (err.code === 404) data = { status: 'NOT_FOUND' };
    else throw err;
  }
  let result = { status: 'pending' };
  if (data.status === 'SUCCESS') {
    if (data.merchant_transaction_id && data.merchant_transaction_id !== ref) {
      result = { status: 'pending' }; // réponse incohérente : on ne valide pas
    } else {
      result = {
        status: 'succeeded',
        amount: data.amount !== undefined ? Number(data.amount) : undefined,
        method: METHOD_LABELS[data.payment_method] || null,
      };
    }
  } else if (['FAILED', 'EXPIRED', 'INSUFFICIENT_BALANCE'].includes(data.status)) {
    result = { status: 'failed' };
  }
  cache.set(ref, { at: Date.now(), result });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return result;
}

// Pas d'annulation dans l'API : on réutilise le même guichet tant que le paiement est en cours.
async function cancel() {}

function sameToken(expected, received) {
  const a = Buffer.from(String(expected || ''));
  const b = Buffer.from(String(received || ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function mount(app, { settleByRef, getNotifyToken, audit }) {
  app.get('/webhooks/cinetpay', (req, res) => res.send('OK'));

  app.post(
    '/webhooks/cinetpay',
    express.json({ limit: '50kb' }),
    express.urlencoded({ extended: false, limit: '50kb' }),
    async (req, res, next) => {
     try {
      const body = req.body || {};
      const ref = String(body.merchant_transaction_id || '');
      if (!ref || !sameToken(await getNotifyToken(ref), body.notify_token)) {
        await audit('webhook', 'webhook.jeton_invalide', null, { ip: req.ip, ref });
        return res.status(401).send('Jeton invalide');
      }
      try {
        await settleByRef(ref);
      } catch (err) {
        console.error('[cinetpay] notification non traitée :', err.message);
      }
      res.send('OK');
     } catch (err) {
      next(err);
     }
    }
  );
}

/** Vérification de connexion utilisée par "npm run check:cinetpay". */
async function checkConnection() {
  await getToken(true);
  return true;
}

module.exports = {
  name: 'CinetPay',
  collectsPayerDetails: false, // opérateur et numéro choisis sur la page CinetPay
  reuseCheckout: true,
  amountStep: 1,
  createCheckout,
  verify,
  cancel,
  mount,
  checkConnection,
};
