const crypto = require('crypto');

/** Hachage du PIN (scrypt + sel aléatoire). Le PIN n'est jamais stocké en clair. */
function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPin(pin, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(pin, Buffer.from(saltHex, 'hex'), 32);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Signature d'un webhook : HMAC-SHA256 de "horodatage.corps". */
function signWebhook(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function verifyWebhook(secret, timestamp, body, signature) {
  const ts = Number(timestamp);
  // Refuse les messages trop anciens (protection contre le rejeu).
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, body), 'hex');
  const actual = Buffer.from(String(signature || ''), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/** Numéro ivoirien à 10 chiffres (01, 05 ou 07), avec ou sans +225. Renvoie null si invalide. */
function normalizePhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('225')) digits = digits.slice(3);
  return /^(01|05|07)\d{8}$/.test(digits) ? digits : null;
}

const maskPhone = (phone) => (phone ? `${phone.slice(0, 2)} •• •• •• ${phone.slice(-2)}` : null);

/** Limiteur de tentatives simple, en mémoire. */
function rateLimiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.reset < now) hits.delete(key);
  }, windowMs).unref();

  return {
    /** true si l'appel est autorisé. */
    allow(key) {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || entry.reset < now) {
        entry = { count: 0, reset: now + windowMs };
        hits.set(key, entry);
      }
      entry.count += 1;
      return entry.count <= max;
    },
    clear(key) {
      hits.delete(key);
    },
  };
}

/** Limiteur stocké en base : partagé entre toutes les instances Vercel. */
function sharedRateLimiter(db, name, max, windowMs) {
  return {
    async allow(key) {
      const now = Date.now();
      const row = await db.get(
        `INSERT INTO rate_limits (key, count, reset) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN reset < ? THEN 1 ELSE count + 1 END,
           reset = CASE WHEN reset < ? THEN excluded.reset ELSE reset END
         RETURNING count`,
        `${name}:${key}`, now + windowMs, now, now
      );
      return row.count <= max;
    },
    async clear(key) {
      await db.run('DELETE FROM rate_limits WHERE key = ?', `${name}:${key}`);
    },
  };
}

module.exports = {
  sharedRateLimiter,
  hashPin,
  verifyPin,
  randomId,
  sha256,
  signWebhook,
  verifyWebhook,
  normalizePhone,
  maskPhone,
  rateLimiter,
};
