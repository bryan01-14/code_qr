// Fonctions partagées par toutes les pages.
const $ = (id) => document.getElementById(id);

// Espace insécable normal (l'espace fine disparaît avec certaines polices).
const fcfa = (n) => new Intl.NumberFormat('fr-FR').format(n).replace(/\u202f/g, '\u00a0');

const STATUS = {
  pending: 'En attente',
  processing: 'En cours',
  paid: 'Payé',
  failed: 'Échoué',
  expired: 'Expiré',
};

const dateTime = (ms) =>
  new Date(ms).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function countdown(expiresAt) {
  const s = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

async function api(url, body) {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* réponse sans JSON */
  }
  if (!res.ok) {
    const err = new Error(data.error || 'Une erreur est survenue. Réessayez.');
    err.status = res.status;
    throw err;
  }
  return data;
}

function showError(el, message) {
  el.textContent = message || '';
  el.hidden = !message;
}
