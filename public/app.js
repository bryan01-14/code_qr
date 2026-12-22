// Espace vendeur : connexion, création de vente, QR code, suivi en direct.
let registerMode = false;
let currentId = null;
let sales = [];
let pollTimer = null;

function setAuthMode(register) {
  registerMode = register;
  $('name-field').hidden = !register;
  $('auth-title').textContent = register ? 'Créer votre compte' : 'Connexion vendeur';
  $('auth-sub').textContent = register
    ? 'Deux minutes suffisent. Vous pourrez encaisser tout de suite.'
    : 'Heureux de vous revoir. Entrez votre numéro et votre code PIN.';
  $('auth-switch-text').textContent = register ? 'Déjà inscrit ?' : 'Pas encore de compte ?';
  $('auth-submit').textContent = register ? 'Créer mon compte' : 'Se connecter';
  $('auth-switch').textContent = register ? 'Se connecter' : 'Créer un compte vendeur';
  $('pin').autocomplete = register ? 'new-password' : 'current-password';
  showError($('auth-error'), '');
}

function showAuth() {
  clearInterval(pollTimer);
  $('dash').hidden = true;
  $('logout').hidden = true;
  $('auth').hidden = false;
}

// Icônes (SVG fixes, aucun contenu utilisateur).
const ICONS = {
  skin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="3"/><rect x="8.5" y="5" width="4" height="4" rx="1.2"/><path d="M9 14.5l6-3M9 18l6-3"/></svg>',
  film: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="3"/><path d="M9 7.5l3-1.5 3 1.5v3c0 2-1.4 3.2-3 3.7-1.6-.5-3-1.7-3-3.7z"/><path d="M10 18.5h4"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  cross: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  dash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M7 12h10"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 7v6M12 17h.01"/></svg>',
};
const STATUS_ICON = { paid: 'check', pending: 'clock', processing: 'clock', failed: 'cross', expired: 'dash' };

// ---------- Catalogue : choix du produit, quantité, total automatique ----------
let catalog = [];
let limits = { min: 100, max: 1000000, maxQuantity: 999 };
let chosen = null;

function setupCatalog(me) {
  catalog = me.products || [];
  limits = { ...limits, ...(me.limits || {}) };
  const box = $('choices');
  box.textContent = '';
  for (const p of catalog) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'choice';
    b.setAttribute('role', 'radio');
    b.dataset.id = p.id;
    const ic = document.createElement('span');
    ic.className = 'ic';
    ic.innerHTML = ICONS[p.id] || ICONS.box;
    const txt = document.createElement('div');
    const n = document.createElement('b');
    n.textContent = p.name;
    const pr = document.createElement('span');
    pr.textContent = `${fcfa(p.price)} FCFA`;
    txt.append(n, pr);
    b.append(ic, txt);
    b.addEventListener('click', () => choose(p.id));
    box.append(b);
  }
  if (!chosen || !catalog.some((p) => p.id === chosen)) chosen = catalog[0]?.id || null;
  choose(chosen);
}

function choose(id) {
  chosen = id;
  for (const b of $('choices').children) {
    const on = b.dataset.id === id;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  updateTotal();
}

function getQty() {
  const n = parseInt($('qty').value.replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function setQty(n) {
  $('qty').value = String(Math.max(1, Math.min(limits.maxQuantity, n)));
  updateTotal();
}

function updateTotal() {
  const item = catalog.find((p) => p.id === chosen);
  const qty = getQty();
  const total = item ? item.price * qty : 0;
  $('total').textContent = fcfa(total);
  $('total-detail').textContent = item && qty ? `${qty} × ${fcfa(item.price)} FCFA` : '';
  let hint = '';
  if (!item) hint = 'Choisissez un produit.';
  else if (qty < 1) hint = 'Indiquez une quantité.';
  else if (total < limits.min) hint = `Minimum ${fcfa(limits.min)} FCFA par paiement (soit au moins ${Math.ceil(limits.min / item.price)} ${item.name}).`;
  else if (total > limits.max) hint = `Maximum ${fcfa(limits.max)} FCFA par paiement.`;
  $('total-hint').textContent = hint;
  $('total-hint').hidden = !hint;
  $('sale-submit').disabled = Boolean(hint);
  $('qty-minus').disabled = qty <= 1;
}

$('qty-minus').addEventListener('click', () => setQty(getQty() - 1));
$('qty-plus').addEventListener('click', () => setQty(getQty() + 1));
$('qty').addEventListener('input', () => {
  $('qty').value = $('qty').value.replace(/\D/g, '').slice(0, 3);
  updateTotal();
});
$('qty').addEventListener('blur', () => setQty(getQty() || 1));

function greet(me) {
  const h = new Date().getHours();
  $('hello').textContent = `${h < 18 ? 'Bonjour' : 'Bonsoir'}, ${me.name}`;
  const d = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  $('today-date').textContent = d.charAt(0).toUpperCase() + d.slice(1);
}

function showDash(me) {
  const apply = (m) => {
    setupCatalog(m);
    greet(m);
  };
  if (me) apply(me);
  else api('/api/me').then(apply).catch(() => {});
  $('auth').hidden = true;
  $('dash').hidden = false;
  $('logout').hidden = false;
  refresh();
  clearInterval(pollTimer);
  pollTimer = setInterval(refresh, 2500);
}

function renderCurrent() {
  const sale = sales.find((s) => s.id === currentId);
  $('current-empty').hidden = Boolean(sale);
  if (!sale) {
    $('current-qr').hidden = true;
    $('current-done').hidden = true;
    return;
  }
  const live = sale.status === 'pending' || sale.status === 'processing' || sale.status === 'failed';
  $('current-qr').hidden = !live;
  $('current-done').hidden = live;

  if (live) {
    $('cur-amount').textContent = fcfa(sale.amount);
    $('cur-product').textContent = sale.product;
    $('cur-status').textContent = sale.status === 'failed' ? 'Échec, nouvel essai possible' : STATUS[sale.status];
    $('cur-status').className = `badge ${sale.status}`;
    $('cur-timer').textContent = countdown(sale.expiresAt);
    const span = sale.expiresAt - sale.createdAt;
    const left = Math.max(0, sale.expiresAt - Date.now());
    $('cur-bar').style.width = `${span > 0 ? (left / span) * 100 : 0}%`;
    $('cur-bar-wrap').classList.toggle('low', left < 60000);
    $('cur-url').textContent = sale.payUrl;
  } else {
    const paid = sale.status === 'paid';
    $('current-done').className = `state ${paid ? 'ok' : 'bad'}`;
    $('done-icon').innerHTML = paid ? ICONS.check : ICONS.alert;
    $('done-title').textContent = paid ? `${fcfa(sale.amount)} FCFA reçus` : 'QR code expiré';
    $('done-text').textContent = paid
      ? [sale.product, sale.method, sale.payerPhone].filter(Boolean).join(' · ')
      : 'Créez une nouvelle vente pour générer un autre QR code.';
  }
}

$('new-sale').addEventListener('click', () => {
  currentId = null;
  renderCurrent();
  $('sale-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

const timeOnly = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const sameDay = (ms) => new Date(ms).toDateString() === new Date().toDateString();

function renderSales() {
  const list = $('sales');
  list.replaceChildren();
  $('no-sales').hidden = sales.length > 0;
  $('sales-count').textContent = sales.length ? `${sales.length} vente${sales.length > 1 ? 's' : ''}` : '';
  for (const s of sales) {
    const li = document.createElement('li');
    li.className = s.status;
    const ico = document.createElement('span');
    ico.className = `ico ${s.status}`;
    ico.innerHTML = ICONS[STATUS_ICON[s.status]] || ICONS.dash;

    const what = document.createElement('div');
    what.className = 'what';
    const name = document.createElement('b');
    name.textContent = s.product;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = (sameDay(s.createdAt) ? `Aujourd'hui, ${timeOnly(s.createdAt)}` : dateTime(s.createdAt)) + (s.method ? ` · ${s.method}` : '');
    what.append(name, meta);

    const right = document.createElement('div');
    right.className = 'right';
    const amount = document.createElement('b');
    amount.textContent = `${fcfa(s.amount)} F`;
    const badge = document.createElement('span');
    badge.className = `badge ${s.status}`;
    badge.textContent = STATUS[s.status];
    right.append(amount, badge);

    li.append(ico, what, right);
    list.append(li);
  }
}

async function refresh() {
  try {
    const data = await api('/api/sales');
    sales = data.sales;
    $('today-total').textContent = fcfa(data.today.total);
    $('today-count').textContent = data.today.count;
    const last = sales.filter((x) => x.status === 'paid' && x.paidAt).sort((x, y) => y.paidAt - x.paidAt)[0];
    $('last-paid').textContent = last ? timeOnly(last.paidAt) : '—';
    renderCurrent();
    renderSales();
  } catch (err) {
    if (err.status === 401) showAuth();
  }
}

$('auth-switch').addEventListener('click', () => setAuthMode(!registerMode));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('auth-error'), '');
  const body = { phone: $('phone').value, pin: $('pin').value };
  if (registerMode) body.name = $('name').value;
  try {
    await api(registerMode ? '/api/auth/register' : '/api/auth/login', body);
    $('pin').value = '';
    showDash();
  } catch (err) {
    showError($('auth-error'), err.message);
  }
});

$('logout').addEventListener('click', async () => {
  await api('/api/auth/logout', {}).catch(() => {});
  currentId = null;
  showAuth();
});

$('sale-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('sale-error'), '');
  if ($('sale-submit').disabled) return;
  try {
    const sale = await api('/api/sales', { productId: chosen, quantity: getQty() });
    currentId = sale.id;
    $('qr').src = `/api/sales/${sale.id}/qr.svg`;
    setQty(1); // prêt pour la vente suivante, même produit
    await refresh();
    $('current').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    showError($('sale-error'), err.message);
  }
});

// Le compte à rebours avance chaque seconde, sans attendre le serveur.
setInterval(() => {
  if (currentId && !$('dash').hidden) renderCurrent();
}, 1000);

api('/api/me').then(showDash).catch(showAuth);
