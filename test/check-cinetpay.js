/**
 * Vérifie vos identifiants CinetPay (fichier .env) SANS créer de paiement : npm run check:cinetpay
 */
process.env.PAYMENT_PROVIDER = 'cinetpay';
const config = require('../src/config');
const provider = require('../src/providers');

(async () => {
  console.log(`Serveur CinetPay : ${config.cinetpay.baseUrl}`);
  try {
    await provider.checkConnection();
    console.log('OK : connexion à CinetPay réussie, vos identifiants sont valides.');
    if (!/^https:\/\//.test(config.publicUrl)) {
      console.log('À faire : renseigner PUBLIC_URL (adresse https publique) dans .env avant d\'encaisser.');
    }
  } catch (err) {
    console.log('ÉCHEC : ' + err.message);
    if (err.code === 1005 || err.status === 'INVALID_CREDENTIALS') {
      console.log('-> Clé ou mot de passe API incorrect. Le mot de passe API se définit dans le');
      console.log('   back-office CinetPay ; ce n\'est pas forcément le mot de passe de connexion au compte.');
    } else if (err.code === 2011 || err.status === 'NOT_ALLOWED') {
      console.log('-> Adresse IP non autorisée : ajoutez celle de votre serveur dans le back-office CinetPay.');
    } else if (err.cause || /fetch failed|ENOTFOUND|ECONN/.test(err.message)) {
      console.log('-> Problème réseau : vérifiez la connexion Internet de ce PC.');
    }
    process.exitCode = 1;
  }
})();
