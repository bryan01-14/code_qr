const config = require('./config');
const { db, audit } = require('./db');
const provider = require('./providers');
const { randomId } = require('./security');

const GRACE_MS = 5 * 60 * 1000; // délai laissé à un paiement déjà lancé chez l'opérateur

const TX_SQL = `
  SELECT t.*, v.name AS vendor_name
  FROM transactions t JOIN vendors v ON v.id = t.vendor_id
  WHERE t.id = ?`;
const getTx = (id) => db.get(TX_SQL, id);

async function createSale(vendorId, product, amount) {
  const id = randomId(16); // 128 bits : impossible à deviner
  const now = Date.now();
  await db.run(`INSERT INTO transactions (id, vendor_id, product, amount, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`, id, vendorId, product, amount, now, now + config.qrTtlMs);
  await audit(`vendeur:${vendorId}`, 'vente.creee', id, { amount });
  return await getTx(id);
}

/** Fait expirer la transaction si son délai est dépassé, puis renvoie son état à jour. */
async function loadTx(id) {
  const tx = await getTx(id);
  if (!tx) return null;
  const now = Date.now();
  const limit = tx.status === 'processing' ? tx.expires_at + GRACE_MS : tx.expires_at;
  if (['pending', 'failed', 'processing'].includes(tx.status) && now > limit) {
    const r = await db.run(`UPDATE transactions SET status = 'expired' WHERE id = ? AND status = ?`, id, tx.status);
    if (r.changes) await audit('systeme', 'vente.expiree', id);
    return await getTx(id);
  }
  return tx;
}

/**
 * Règlement d'une transaction. C'est LE seul endroit où une vente passe à "payé".
 * On ne croit ni l'application ni le contenu du webhook : on redemande le statut
 * à l'opérateur, et on vérifie que la référence et le montant correspondent.
 */
async function settle(txId, ref, source) {
  const tx = await getTx(txId);
  if (!tx || !ref || tx.provider_ref !== ref) return 'ignored';

  let verified;
  try {
    verified = await provider.verify(ref, { force: source === 'webhook' });
  } catch (err) {
    console.error('[paiement] vérification impossible :', err.message);
    return 'pending'; // on réessaiera à la prochaine vérification
  }
  if (verified.status !== 'succeeded' && verified.status !== 'failed') return 'pending';

  const wrongTx = verified.clientReference !== undefined && verified.clientReference !== tx.id;
  const wrongAmount = verified.amount !== undefined && verified.amount !== tx.amount;
  if (wrongTx || wrongAmount) {
    await audit(source, 'paiement.incoherent', tx.id, { ref, verified });
    return 'mismatch';
  }

  if (verified.status === 'succeeded') {
    // Mise à jour conditionnelle : un second appel ne change plus rien (pas de double validation).
    const r = await db.run(`UPDATE transactions SET status = 'paid', paid_at = ?, method = COALESCE(?, method)
         WHERE id = ? AND provider_ref = ? AND status IN ('processing', 'expired')`, Date.now(), verified.method || null, tx.id, ref);
    if (r.changes) await audit(source, 'paiement.valide', tx.id, { ref, amount: tx.amount });
    return 'paid';
  }

  const r = await db.run(`UPDATE transactions SET status = 'failed'
       WHERE id = ? AND provider_ref = ? AND status = 'processing'`, tx.id, ref);
  if (r.changes) await audit(source, 'paiement.echoue', tx.id, { ref });
  return 'failed';
}

/** L'acheteur a choisi son moyen de paiement : on ouvre une session chez l'opérateur. */
async function initiate(txId, method, phone) {
  let tx = await loadTx(txId);
  if (!tx) return { error: 'Vente introuvable.', code: 404 };

  // Un paiement était déjà lancé : on vérifie d'abord qu'il n'a pas abouti entre-temps.
  if (tx.status === 'processing' && tx.provider_ref) {
    await settle(tx.id, tx.provider_ref, 'verification');
    tx = await loadTx(txId);
    if (tx.status === 'processing') {
      // Même guichet tant que le paiement est en cours : évite deux paiements pour une vente.
      if (provider.reuseCheckout && tx.checkout_url) return { checkoutUrl: tx.checkout_url };
      await provider.cancel(tx.provider_ref);
    }
  }

  if (tx.status === 'paid') return { error: 'Cette vente est déjà payée.', code: 409 };
  if (tx.status === 'expired') return { error: 'Ce QR code a expiré. Demandez-en un nouveau au vendeur.', code: 410 };

  let checkout;
  try {
    checkout = await provider.createCheckout({
      txId: tx.id,
      amount: tx.amount, // montant relu en base, jamais reçu du téléphone
      method,
      phone,
      merchant: tx.vendor_name,
      product: tx.product,
    });
  } catch (err) {
    console.error('[paiement]', err.message, err.cause ? `(${err.cause.code || err.cause.message})` : '');
    await audit('systeme', 'paiement.creation_refusee', tx.id, { message: err.message });
    return { error: 'Le service de paiement ne répond pas. Réessayez dans un instant.', code: 502 };
  }

  const r = await db.run(`UPDATE transactions SET status = 'processing', method = ?, payer_phone = ?, provider_ref = ?, checkout_url = ?, notify_token = ?
       WHERE id = ? AND status IN ('pending', 'failed', 'processing')`, method, phone, checkout.ref, checkout.checkoutUrl, checkout.notifyToken || null, tx.id);
  if (!r.changes) {
    await provider.cancel(checkout.ref);
    return { error: 'Cette vente ne peut plus être payée.', code: 409 };
  }
  await audit('acheteur', 'paiement.lance', tx.id, { method, ref: checkout.ref });
  return { checkoutUrl: checkout.checkoutUrl };
}

/** Lecture avec rattrapage : si un webhook s'est perdu, on revérifie auprès de l'opérateur. */
async function loadTxWithCheck(id) {
  const tx = await loadTx(id);
  if (tx && tx.status === 'processing' && tx.provider_ref) {
    await settle(tx.id, tx.provider_ref, 'verification');
    return await loadTx(id);
  }
  return tx;
}

/** Notification d'une passerelle qui ne donne que sa propre référence. */
async function settleByRef(ref) {
  const row = ref && await db.get('SELECT id FROM transactions WHERE provider_ref = ?', ref);
  return row ? settle(row.id, ref, 'webhook') : 'ignored';
}

async function getNotifyToken(ref) {
  return (await db.get('SELECT notify_token FROM transactions WHERE provider_ref = ?', ref))?.notify_token || null;
}

module.exports = { createSale, loadTx, loadTxWithCheck, settle, settleByRef, getNotifyToken, initiate };
