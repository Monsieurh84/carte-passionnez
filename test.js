/* Recette du serveur Carte Passionnez (Cloudflare Worker + D1), en local. */
const http = require('http');
const crypto = require('crypto');

const HOST = '127.0.0.1', PORT = 8787;
const ok = [], ko = [];
const V = !!process.env.VERBOSE;

function check(label, cond, extra) {
  const line = label + (extra !== undefined ? ' — ' + extra : '');
  (cond ? ok : ko).push(line);
  if (V) console.log((cond ? '  OK    ' : '  ÉCHEC ') + line);
}

function call(path, body, headers = {}) {
  return new Promise((res, rej) => {
    const data = JSON.stringify(body || {});
    const r = http.request({
      host: HOST, port: PORT, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers },
    }, (p) => {
      let b = '';
      p.on('data', (c) => b += c);
      p.on('end', () => { try { res({ status: p.statusCode, body: JSON.parse(b) }); } catch (e) { res({ status: p.statusCode, body: b }); } });
    });
    r.on('error', rej);
    r.write(data); r.end();
  });
}

function hook(order, secret = 'crochet-de-test') {
  const raw = JSON.stringify(order);
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('base64');
  return new Promise((res, rej) => {
    const r = http.request({
      host: HOST, port: PORT, path: '/api/shopify/order-paid', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw),
                 'x-shopify-hmac-sha256': sig },
    }, (p) => { let b = ''; p.on('data', (c) => b += c); p.on('end', () => res({ status: p.statusCode, body: b })); });
    r.on('error', rej); r.write(raw); r.end();
  });
}

(async () => {
  /* 1. Code de la boutique */
  let r = await call('/api/boutique/login', { pin: '9999' });
  check('mauvais code refusé', r.status === 401 && r.body.ok === false);
  r = await call('/api/boutique/login', { pin: '1304' });
  check('bon code accepté', r.body.ok === true && !!r.body.token);
  const B = { 'x-boutique-token': r.body.token };

  r = await call('/api/client/search', { q: '' });
  check('sans jeton, la console est refusée', r.status === 401);
  r = await call('/api/client/search', { q: '' }, { 'x-boutique-token': '9999999999999.deadbeef' });
  check('jeton forgé refusé', r.status === 401);

  /* 2. Création d'un client au comptoir */
  r = await call('/api/client/create', { phone: '06 12 45 88 90', firstName: 'Camille', lastName: 'Durand', email: 'camille@example.com' }, B);
  check('client créé', r.body.ok === true);
  const c = r.body.client;
  check('numéro de carte attribué', /^LP-\d{5}$/.test(c.cardNo || ''), c.cardNo);
  check('téléphone normalisé', c.phone === '+33612458890', c.phone);
  check('jeton de carte émis', typeof c.token === 'string' && c.token.startsWith(c.cardNo + '.'));

  r = await call('/api/client/create', { phone: '0612458890' }, B);
  check('doublon de téléphone renvoie la fiche existante', r.body.existing === true && r.body.client.cardNo === c.cardNo);

  r = await call('/api/client/create', { phone: '123' }, B);
  check('téléphone invalide refusé', r.body.ok === false);

  /* 3. Recherche */
  r = await call('/api/client/search', { q: 'camil' }, B);
  check('recherche par prénom', (r.body.clients || []).length === 1);
  r = await call('/api/client/search', { q: '0612458890' }, B);
  check('recherche par téléphone', (r.body.clients || []).length === 1);
  r = await call('/api/client/search', { q: c.cardNo }, B);
  check('recherche par n° de carte', (r.body.clients || []).length === 1);
  r = await call('/api/client/get', { cardNo: c.cardNo }, B);
  check('fiche lue par n° de carte', r.body.client.id === c.id);

  /* 4. Tampons */
  r = await call('/api/stamp/add', { clientId: c.id, amount: 205, ref: 'Ticket 1' }, B);
  check('premier tampon', r.body.client.stamps === 1 && r.body.client.spent12m === 205);
  for (let i = 2; i <= 5; i++) await call('/api/stamp/add', { clientId: c.id, amount: 100 }, B);
  r = await call('/api/client/get', { cardNo: c.cardNo }, B);
  check('cinq tampons', r.body.client.stamps === 5, r.body.client.stamps);
  check('aucun cadeau à 5', (r.body.client.stamps >= 6) === false);

  r = await call('/api/stamp/add', { clientId: c.id, amount: 100 }, B);
  check('sixième tampon', r.body.client.stamps === 6);
  check('10 ml signalé', (r.body.gifts || []).some((g) => g.key === 'dix_ml'));

  r = await call('/api/gift/claim', { clientId: c.id, giftKey: 'dix_ml' }, B);
  check('10 ml remis', r.body.ok === true && r.body.client.giftsClaimed.dix_ml);
  r = await call('/api/gift/claim', { clientId: c.id, giftKey: 'dix_ml' }, B);
  check('10 ml non remis deux fois', r.body.ok === false);
  r = await call('/api/gift/claim', { clientId: c.id, giftKey: 'grand_format' }, B);
  check('remise grand format refusée avant 12 tampons', r.body.ok === false);

  for (let i = 7; i <= 12; i++) await call('/api/stamp/add', { clientId: c.id, amount: 60 }, B);
  r = await call('/api/client/get', { cardNo: c.cardNo }, B);
  check('douze tampons', r.body.client.stamps === 12, r.body.client.stamps);
  r = await call('/api/stamp/add', { clientId: c.id, amount: 60 }, B);
  check('ajout bloqué à carte pleine', r.body.ok === false);

  r = await call('/api/gift/claim', { clientId: c.id, giftKey: 'grand_format' }, B);
  check('remise grand format accordée', r.body.ok === true);
  check('carte repartie à zéro', r.body.client.stamps === 0, r.body.client.stamps);
  check('un cycle comptabilisé', r.body.client.cycles === 1);
  check('cadeaux remis à zéro', Object.keys(r.body.client.giftsClaimed).length === 0);

  /* 5. Correction */
  await call('/api/stamp/add', { clientId: c.id, amount: 60 }, B);
  r = await call('/api/stamp/remove', { clientId: c.id }, B);
  check('retrait d\'un tampon', r.body.client.stamps === 0);
  r = await call('/api/stamp/remove', { clientId: c.id }, B);
  check('rien à retirer à zéro', r.body.ok === false);

  /* 6. Espace client : jeton personnel */
  r = await call('/api/client/open', { token: c.token });
  check('carte ouverte avec son jeton', r.body.ok === true && r.body.client.cardNo === c.cardNo);
  r = await call('/api/client/open', { token: c.cardNo + '.0000000000000000' });
  check('jeton de carte forgé refusé', r.status === 401);
  r = await call('/api/client/open', { token: 'LP-00001.' + c.token.split('.')[1] });
  check('jeton d\'une autre carte refusé', r.status === 401);

  r = await call('/api/client/movements', { limit: 30 }, { 'x-carte-token': c.token });
  check('historique lisible par le client', (r.body.movements || []).length > 5, (r.body.movements || []).length);
  r = await call('/api/client/movements', {}, {});
  check('historique refusé sans jeton', r.status === 401);

  /* 7. Commande payée sur le site */
  const order = { id: 999001, order_number: 4812, total_price: '189.00',
                  email: 'camille@example.com', customer: { id: 555001, first_name: 'Camille' } };
  let h = await hook(order);
  check('webhook accepté', h.status === 200, h.body);
  r = await call('/api/client/get', { cardNo: c.cardNo }, B);
  check('commande du site créditée', r.body.client.stamps === 1, r.body.client.stamps);
  check('identifiant Shopify rattaché', r.body.client.shopifyCustomerId === 555001);

  h = await hook(order);
  check('commande rejouée non recréditée', h.status === 200 && /déjà créditée/.test(h.body), h.body);
  r = await call('/api/client/get', { cardNo: c.cardNo }, B);
  check('toujours un seul tampon après rejeu', r.body.client.stamps === 1, r.body.client.stamps);

  h = await hook({ id: 999002, order_number: 4813, total_price: '30.00', email: 'camille@example.com' });
  check('commande sous 50 € ignorée', /seuil/.test(h.body), h.body);

  h = await hook({ id: 999003, total_price: '200.00', email: 'x@y.fr' }, 'mauvais-secret');
  check('webhook mal signé refusé', h.status === 401);

  const nouveau = { id: 999004, order_number: 4814, total_price: '260.00',
                    email: 'nouveau@example.com', customer: { id: 555002, first_name: 'Léa', last_name: 'Fabre' } };
  h = await hook(nouveau);
  check('client inconnu créé par le site', h.status === 200);
  r = await call('/api/client/search', { q: 'nouveau@example.com' }, B);
  check('la carte du nouveau client existe', (r.body.clients || []).length === 1 && r.body.clients[0].stamps === 1);
  check('source « web » enregistrée', (r.body.clients[0] || {}).source === 'web');

  /* 8. Suivi */
  r = await call('/api/stats', {}, B);
  check('deux membres', r.body.stats.members === 2, JSON.stringify(r.body.stats));
  check('tampons du mois comptés', r.body.stats.stampsMonth > 10);
  r = await call('/api/today', {}, B);
  check('journée listée', (r.body.movements || []).length > 5);
  check('la journée porte les noms', !!(r.body.movements[0].client || {}).cardNo);

  /* 8 bis. Carte créée par le client, et carte retrouvée */
  r = await call('/api/client/signup', { phone: '07 77 11 22 33', firstName: 'Nadia', lastName: 'Bel', email: 'nadia@example.com' });
  check('le client crée sa carte sans jeton', r.body.ok === true, JSON.stringify(r.body).slice(0, 120));
  const self = r.body.client;
  check('carte créée avec la source « app »', self && self.source === 'app');
  r = await call('/api/client/signup', { phone: '0777112233', firstName: 'Nadia' });
  check('deuxième carte au même numéro refusée', r.status === 409 && r.body.needsRecover === true);
  r = await call('/api/client/signup', { phone: '07 77 11 22 44', firstName: 'A' });
  check('prénom trop court refusé', r.body.ok === false);
  r = await call('/api/client/signup', { phone: 'xxx', firstName: 'Nadia' });
  check('téléphone invalide refusé', r.body.ok === false);

  r = await call('/api/client/recover', { cardNo: self.cardNo, phone: '07 77 11 22 33' });
  check('carte retrouvée avec carte + téléphone', r.body.ok === true && r.body.client.token === self.token);
  r = await call('/api/client/recover', { cardNo: self.cardNo, phone: '06 00 00 00 00' });
  check('mauvais téléphone refusé', r.status === 404);
  r = await call('/api/client/recover', { cardNo: 'LP-99999', phone: '07 77 11 22 33' });
  check('numéro de carte inconnu refusé', r.status === 404);
  r = await call('/api/client/open', { token: self.token });
  check('la carte créée par le client s\'ouvre', r.body.ok === true && r.body.client.cardNo === self.cardNo);

  r = await call('/api/client/movements', { clientId: c.id, limit: 5 }, B);
  check('la console lit aussi l\'historique', r.body.ok === true && (r.body.movements || []).length > 0);

  /* 9. Divers */
  r = await call('/api/route/inconnue', {}, B);
  check('route inconnue renvoie 404', r.status === 404);

  console.log('\n=== RECETTE DU SERVEUR ===\n');
  ok.forEach((l) => console.log('  OK    ' + l));
  if (ko.length) { console.log(''); ko.forEach((l) => console.log('  ÉCHEC ' + l)); }
  console.log('\n' + ok.length + ' réussis, ' + ko.length + ' échecs\n');
  process.exit(ko.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
