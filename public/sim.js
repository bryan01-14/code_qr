// Page de l'opérateur simulé : l'acheteur y saisit son code secret.
const ref = location.pathname.split('/').pop();
const base = `/sim/api/session/${encodeURIComponent(ref)}`;

function gone(returnUrl) {
  $('loading').hidden = true;
  $('form').hidden = true;
  $('gone').hidden = false;
  if (returnUrl) $('back').href = returnUrl;
}

api(base)
  .then((s) => {
    if (s.status !== 'pending') return gone(s.returnUrl);
    $('method').textContent = s.method;
    $('merchant').textContent = s.merchant;
    $('amount').textContent = fcfa(s.amount);
    $('phone').textContent = s.phone.replace(/(\d{2})(?=\d)/g, '$1 ');
    $('loading').hidden = true;
    $('form').hidden = false;
    $('pin').focus();
  })
  .catch(() => gone());

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('error'), '');
  $('confirm').disabled = true;
  try {
    const r = await api(`${base}/confirm`, { pin: $('pin').value });
    location.replace(r.returnUrl);
  } catch (err) {
    showError($('error'), err.message);
    $('confirm').disabled = false;
  }
});

$('cancel').addEventListener('click', async () => {
  try {
    const r = await api(`${base}/cancel`, {});
    location.replace(r.returnUrl);
  } catch {
    gone();
  }
});
