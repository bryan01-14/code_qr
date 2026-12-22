// Point unique où l'on choisit la passerelle de paiement (réglage PAYMENT_PROVIDER du fichier .env).
const config = require('../config');

if (config.provider === 'cinetpay') {
  const missing = [];
  if (!config.cinetpay.apiKey) missing.push('CINETPAY_API_KEY');
  if (!config.cinetpay.apiPassword) missing.push('CINETPAY_API_PASSWORD');
  if (missing.length) {
    throw new Error('PAYMENT_PROVIDER=cinetpay, mais il manque dans le fichier .env : ' + missing.join(', '));
  }
  if (!/^sk_(live|test)_/.test(config.cinetpay.apiKey)) {
    throw new Error('CINETPAY_API_KEY doit commencer par sk_live_ (réel) ou sk_test_ (bac à sable).');
  }
  module.exports = require('./cinetpay');
} else {
  module.exports = require('./simulator');
}
