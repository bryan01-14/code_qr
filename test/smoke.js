/**
 * Test de bout en bout. Lancer le serveur (npm start), puis dans un autre terminal : npm test
 * Vérifie : création de vente, paiement réussi, échec puis nouvel essai, faux webhook rejeté.
 */
const BASE = process.env.BASE || 'http://localhost:3000';
let cookie = '';
let failures = 0;

async function call(path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Cookie: cookie, ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* pas de JSON */
  }
  return { status: res.status, data };
}

function check(label, ok) {
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${label}`);
  if (!ok) failures += 1;
}

const refOf = (url) => url.split('/').pop();

(async () => {
  const phone = '07' + String(Date.now()).slice(-8);
  let r = await call('/api/auth/register', { name: 'Boutique Test', phone, pin: '1234' });
  check('création du compte vendeur', r.status === 201);

  r = await call('/api/me');
  check('catalogue Skin 10 000 / Film 15 000', JSON.stringify(r.data.products.map((p) => [p.id, p.price])) === '[["skin",10000],["film",15000]]');

  // Le montant envoyé par le téléphone est ignoré : seul le prix du catalogue compte.
  r = await call('/api/sales', { productId: 'skin', quantity: 3, amount: 1 });
  check('création de la vente (Skin × 3 = 30 000 FCFA)', r.status === 201 && r.data.status === 'pending' && r.data.amount === 30000 && r.data.product === 'Skin × 3');
  const id = r.data.id;

  r = await call('/api/sales', { productId: 'film', quantity: 5000 });
  check('quantité trop grande refusée', r.status === 400);
  r = await call('/api/sales', { productId: 'skin', quantity: 200 });
  check('total au-dessus du plafond refusé (200 × 10 000)', r.status === 400);
  r = await call('/api/sales', { productId: 'inconnu', quantity: 1 });
  check('produit inconnu refusé', r.status === 400);
  r = await call('/api/sales', { productId: 'film', quantity: 7 });
  check('Film × 7 = 105 000 FCFA', r.status === 201 && r.data.amount === 105000);

  r = await call(`/api/pay/${id}`);
  check('le montant affiché vient du serveur', r.data.amount === 30000 && r.data.vendor === 'Boutique Test');

  // Faux webhook (mauvaise signature) : doit être rejeté et ne rien changer.
  r = await call(
    '/webhooks/payment',
    JSON.stringify({ event_id: 'faux', type: 'payment.succeeded', ref: 'x', client_reference: id, amount: 4500 }),
    { 'X-Timestamp': String(Date.now()), 'X-Signature': 'ab'.repeat(32) }
  );
  check('faux webhook rejeté (401)', r.status === 401);
  r = await call(`/api/pay/${id}`);
  check('la vente reste en attente après le faux webhook', r.data.status === 'pending');

  // Échec (PIN 0000), puis nouvel essai réussi.
  r = await call(`/api/pay/${id}/initiate`, { method: 'wave', phone: '0701020304' });
  check('lancement du paiement', r.status === 200);
  r = await call(`/sim/api/session/${refOf(r.data.checkoutUrl)}/confirm`, { pin: '0000' });
  r = await call(`/api/pay/${id}`);
  check('paiement refusé -> statut "failed"', r.data.status === 'failed');

  r = await call(`/api/pay/${id}/initiate`, { method: 'orange', phone: '+225 07 01 02 03 04' });
  const ref = refOf(r.data.checkoutUrl);
  r = await call(`/sim/api/session/${ref}/confirm`, { pin: '4321' });
  r = await call(`/api/pay/${id}`);
  check('paiement validé -> statut "paid"', r.data.status === 'paid' && r.data.method === 'Orange Money');

  r = await call(`/sim/api/session/${ref}/confirm`, { pin: '4321' });
  check('double confirmation refusée', r.status === 409);
  r = await call(`/api/pay/${id}/initiate`, { method: 'mtn', phone: '0501020304' });
  check('vente déjà payée : second paiement refusé', r.status === 409);

  r = await call('/api/sales');
  check('total du jour mis à jour', r.data.today.total >= 30000 && r.data.sales.find((s) => s.id === id)?.status === 'paid');

  console.log(failures ? `\n${failures} vérification(s) en échec.` : '\nTout fonctionne.');
  process.exit(failures ? 1 : 0);
})();
