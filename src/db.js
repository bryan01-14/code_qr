// SQLite via libSQL : fichier local sur votre PC, base Turso en ligne (Vercel).
const { createClient } = require('@libsql/client');
const config = require('./config');

const client = createClient({ url: config.db.url, authToken: config.db.authToken });

const SCHEMA = `

  CREATE TABLE IF NOT EXISTS vendors (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    phone      TEXT NOT NULL UNIQUE,
    pin_hash   TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    vendor_id  INTEGER NOT NULL REFERENCES vendors(id),
    expires_at INTEGER NOT NULL
  );

  -- status : pending | processing | paid | failed | expired
  CREATE TABLE IF NOT EXISTS transactions (
    id           TEXT PRIMARY KEY,
    vendor_id    INTEGER NOT NULL REFERENCES vendors(id),
    product      TEXT NOT NULL,
    amount       INTEGER NOT NULL CHECK (amount > 0),
    status       TEXT NOT NULL DEFAULT 'pending',
    method       TEXT,
    payer_phone  TEXT,
    provider_ref TEXT,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    paid_at      INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_tx_vendor ON transactions(vendor_id, created_at DESC);

  -- Idempotence : un même événement de webhook n'est traité qu'une fois.
  CREATE TABLE IF NOT EXISTS webhook_events (
    event_id    TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id     INTEGER PRIMARY KEY,
    at     INTEGER NOT NULL,
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    tx_id  TEXT,
    detail TEXT
  );

  CREATE TABLE IF NOT EXISTS rate_limits (
    key   TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sim_sessions (
    ref      TEXT PRIMARY KEY,
    tx_id    TEXT NOT NULL,
    amount   INTEGER NOT NULL,
    method   TEXT,
    phone    TEXT,
    merchant TEXT,
    status   TEXT NOT NULL
  );
`;

async function init() {
  await client.executeMultiple(SCHEMA);
  // Migrations des anciennes bases locales.
  const { rows } = await client.execute('PRAGMA table_info(transactions)');
  for (const column of ['checkout_url', 'notify_token']) {
    if (!rows.some((c) => c.name === column)) await client.execute(`ALTER TABLE transactions ADD COLUMN ${column} TEXT`);
  }
}

let initialized = null;
/** Crée les tables une seule fois par instance ; réessaie au prochain appel en cas d'échec. */
function ready() {
  initialized ||= init().catch((err) => {
    initialized = null;
    throw err;
  });
  return initialized;
}

async function exec(sql, args) {
  await ready();
  return client.execute({ sql, args });
}

const db = {
  get: async (sql, ...args) => (await exec(sql, args)).rows[0],
  all: async (sql, ...args) => (await exec(sql, args)).rows,
  run: async (sql, ...args) => {
    const r = await exec(sql, args);
    return { changes: r.rowsAffected, lastInsertRowid: Number(r.lastInsertRowid ?? 0) };
  },
  close: () => client.close(),
};

/** Journal d'audit : qui a fait quoi, sur quelle transaction. */
async function audit(actor, action, txId = null, detail = null) {
  await db.run(
    'INSERT INTO audit_log (at, actor, action, tx_id, detail) VALUES (?, ?, ?, ?, ?)',
    Date.now(), actor, action, txId, detail ? JSON.stringify(detail) : null
  );
}

module.exports = { db, audit, ready };
