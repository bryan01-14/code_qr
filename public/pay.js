// Page acheteur : ouverte en scannant le QR code. Aucun compte nécessaire.
const txId = location.pathname.split('/').pop();
let tx = null;
let method = null;
let forceForm = false; // l'acheteur veut changer de moyen de paiement
let pollTimer = null;

function show(view) {
  $('loading').hidden = true;
  for (const id of ['view-stop', 'view-pay', 'view-wait', 'view-paid']) $(id).hidden = id !== view;
}

function stop(title, text) {
  clearInterval(pollTimer);
  $('stop-title').textContent = title;
  $('stop-text').textContent = text;
  show('view-stop');
}

function buildMethods() {
  const box = $('methods');
  if (box.children.length) return;
  for (const [key, label] of Object.entries(tx.methods)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'method';
    btn.setAttribute('aria-pressed', 'false');
    const dot = document.createElement('span');
    dot.className = `dot ${key}`;
    btn.append(dot, label);
    btn.addEventListener('click', () => {
      method = key;
      for (const b of box.children) b.setAttribute('aria-pressed', String(b === btn));
    });
    box.append(btn);
  }
}

function updateTimer() {
  $('timer').textContent = countdown(tx.expiresAt);
  const span = tx.expiresAt - (tx.createdAt || tx.expiresAt - 600000);
  const left = Math.max(0, tx.expiresAt - Date.now());
  $('bar').style.width = `${span > 0 ? (left / span) * 100 : 0}%`;
  $('bar-wrap').classList.toggle('low', left < 60000);
}

function render() {
  if (tx.status === 'paid') {
    clearInterval(pollTimer);
    $('r-amount').textContent = fcfa(tx.amount);
    $('r-no').textContent = tx.receiptNo;
    $('r-vendor').textContent = tx.vendor;
    $('r-product').textContent = tx.product;
    $('r-method').textContent = tx.method;
    $('r-phone').textContent = tx.payerPhone || '';
    $('r-phone-row').hidden = !tx.payerPhone;
    $('r-date').textContent = dateTime(tx.paidAt);
    return show('view-paid');
  }
  if (tx.status === 'expired') {
    return stop('QR code expiré', 'Demandez au vendeur de générer un nouveau QR code.');
  }
  if (tx.status === 'processing' && !forceForm) {
    $('retry').textContent = tx.collect ? 'Choisir un autre moyen de paiement' : 'Reprendre le paiement';
    return show('view-wait');
  }

  $('collect').hidden = !tx.collect;
  $('redirect-note').hidden = tx.collect;
  if (tx.collect) buildMethods();
  $('vendor').textContent = tx.vendor;
  $('vendor-initial').textContent = (tx.vendor || '?').trim().charAt(0).toUpperCase();
  $('amount').textContent = fcfa(tx.amount);
  $('product').textContent = tx.product;
  updateTimer();
  $('pay-btn').textContent = `Payer ${fcfa(tx.amount)} FCFA`;
  $('failed-note').hidden = tx.status !== 'failed';
  show('view-pay');
}

async function load() {
  try {
    tx = await api(`/api/pay/${encodeURIComponent(txId)}`);
    render();
  } catch (err) {
    if (err.status === 404) stop('Vente introuvable', 'Ce QR code ne correspond à aucune vente. Vérifiez auprès du vendeur.');
  }
}

async function startPayment(button, errorBox) {
  showError(errorBox, '');
  button.disabled = true;
  try {
    const body = tx.collect ? { method, phone: $('phone').value } : {};
    const { checkoutUrl } = await api(`/api/pay/${encodeURIComponent(txId)}/initiate`, body);
    location.href = checkoutUrl; // direction : la page de paiement de l'opérateur
  } catch (err) {
    showError(errorBox, err.message);
    button.disabled = false;
  }
}

$('pay-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (tx.collect && !method) return showError($('pay-error'), 'Choisissez un moyen de paiement.');
  startPayment($('pay-btn'), $('pay-error'));
});

$('retry').addEventListener('click', () => {
  if (!tx.collect) return startPayment($('retry'), $('wait-error'));
  forceForm = true;
  render();
});

$('print').addEventListener('click', () => window.print());

setInterval(() => {
  if (tx && !$('view-pay').hidden) updateTimer();
}, 1000);

load();
pollTimer = setInterval(load, 2000);
