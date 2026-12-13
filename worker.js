/* ===========================================================================
   Carte Passionnez — serveur (Cloudflare Worker + base D1)

   Un seul fichier. Il détient seul le jeton Shopify et le code de la boutique ;
   le navigateur ne peut rien écrire de lui-même.

   Variables à régler dans Cloudflare (Settings → Variables) :
     BOUTIQUE_PIN           code à 4 chiffres du comptoir      (secret)
     APP_SECRET             longue chaîne aléatoire            (secret)
     SHOPIFY_SHOP           p9xwkt-q0.myshopify.com            (texte)
     SHOPIFY_ADMIN_TOKEN    shpat_…                            (secret)
     SHOPIFY_WEBHOOK_SECRET fourni par Shopify                 (secret)
     ALLOWED_ORIGIN         https://carte.lespassionnez.com    (texte)
   Liaison : DB → la base D1 « carte-passionnez »
   =========================================================================== */

import APP from './app.html';           // l'application, en un seul fichier

const RULES = {
  stampsPerCard: 12,
  giftAt: [6, 12],
  minAmount: 50,
  giftKeys: { 6: 'dix_ml', 12: 'grand_format' },
};

const TIERS = [[800, 'Connaisseur'], [300, 'Initié'], [0, 'Passionné']];
const tierName = (spent) => (TIERS.find(([from]) => spent >= from) || TIERS[2])[1];

/* ---------- Réponses et CORS ------------------------------------------- */

const cors = (env) => ({
  'access-control-allow-origin': env.ALLOWED_ORIGIN || '*',
  'access-control-allow-headers': 'content-type, x-boutique-token, x-carte-token',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-max-age': '86400',
  'vary': 'origin',
});

const json = (env, body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors(env) },
  });

const fail = (env, msg, status = 400) => json(env, { ok: false, error: msg }, status);

/* ---------- Petits utilitaires ------------------------------------------ */

const enc = new TextEncoder();
const nowISO = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const uid = () => crypto.randomUUID();

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparaison à temps constant. */
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Téléphone français normalisé en +33XXXXXXXXX. */
function normPhone(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/[^\d+]/g, '');
  if (s.startsWith('0033')) s = '+33' + s.slice(4);
  if (s.startsWith('33') && s.length === 11) s = '+' + s;
  if (s.startsWith('0') && s.length === 10) s = '+33' + s.slice(1);
  if (!s.startsWith('+')) return null;
  return /^\+\d{9,15}$/.test(s) ? s : null;
}

function giftsDue(c) {
  let claimed = {};
  try { claimed = JSON.parse(c.gifts_claimed || '{}'); } catch (e) { claimed = {}; }
  return RULES.giftAt
    .filter((n) => c.stamps >= n && !claimed[RULES.giftKeys[n]])
    .map((n) => ({ at: n, key: RULES.giftKeys[n] }));
}

/* ---------- Jetons ------------------------------------------------------ */

// Console boutique : le code à 4 chiffres s'échange contre un jeton de 12 h.
async function issueBoutique(env, hours = 12) {
  const exp = String(Date.now() + hours * 3600_000);
  return exp + '.' + (await hmacHex(env.APP_SECRET, 'boutique:' + exp));
}
async function checkBoutique(env, req) {
  const tok = req.headers.get('x-boutique-token') || '';
  const [exp, sig] = tok.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return same(sig, await hmacHex(env.APP_SECRET, 'boutique:' + exp));
}

// Carte du client : un jeton personnel, sans mot de passe ni code à saisir.
// Il voyage dans le QR de la carte et dans le lien envoyé après une commande.
async function cardToken(env, cardNo) {
  return (await hmacHex(env.APP_SECRET, 'carte:' + cardNo)).slice(0, 16);
}
async function checkCard(env, req) {
  const tok = req.headers.get('x-carte-token') || '';
  const [cardNo, sig] = tok.split('.');
  if (!cardNo || !sig) return null;
  return same(sig, await cardToken(env, cardNo)) ? cardNo : null;
}

/* ---------- Miroir vers Shopify ----------------------------------------- */

const API = '2026-10';

async function shopify(env, query, variables) {
  if (!env.SHOPIFY_SHOP || !env.SHOPIFY_ADMIN_TOKEN) return null;
  const r = await fetch(`https://${env.SHOPIFY_SHOP}/admin/api/${API}/graphql.json`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-access-token': env.SHOPIFY_ADMIN_TOKEN,
    },
    body: JSON.stringify({ query, variables }),
  });
  return r.ok ? await r.json() : null;
}

/** Recopie le compteur dans les métachamps de la fiche client Shopify. */
async function mirror(env, c) {
  if (!c || !c.shopify_customer_id) return;
  const gid = `gid://shopify/Customer/${c.shopify_customer_id}`;
  const m = [
    ['card_no', 'single_line_text_field', String(c.card_no)],
    ['stamps', 'number_integer', String(c.stamps)],
    ['cycles', 'number_integer', String(c.cycles)],
    ['tier', 'single_line_text_field', tierName(Number(c.spent_12m || 0))],
    ['gifts_claimed', 'json', c.gifts_claimed || '{}'],
  ].map(([key, type, value]) => ({ ownerId: gid, namespace: 'loyalty', key, type, value }));

  try {
    await shopify(env,
      `mutation set($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
      { m });
  } catch (e) { /* le tampon reste enregistré de notre côté */ }
}

/** Retrouve l'identifiant client Shopify par e-mail ou téléphone. */
async function findShopifyCustomer(env, email, phone) {
  const parts = [];
  if (email) parts.push(`email:${JSON.stringify(email)}`);
  if (phone) parts.push(`phone:${JSON.stringify(phone)}`);
  if (!parts.length) return null;
  const res = await shopify(env,
    `query find($q:String!){ customers(first:1, query:$q){ nodes{ id } } }`,
    { q: parts.join(' OR ') });
  const id = res?.data?.customers?.nodes?.[0]?.id;
  return id ? Number(String(id).split('/').pop()) : null;
}

/* La date de naissance : on ne retient que le jour et le mois.
   L'année n'est ni demandée ni conservée. */
function normBirthday(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let d, m;
  let k = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);          // 1990-01-14
  if (k) { m = +k[2]; d = +k[3]; }
  else {
    k = s.match(/^(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.]\d{2,4})?$/); // 14/01
    if (!k) return null;
    d = +k[1]; m = +k[2];
  }
  const jours = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!(m >= 1 && m <= 12)) return null;
  if (!(d >= 1 && d <= jours[m - 1])) return null;
  return String(d).padStart(2, '0') + '/' + String(m).padStart(2, '0');
}

/* ---------- Accès à la base --------------------------------------------- */

const SEL = 'SELECT * FROM clients WHERE ';

const byId = (db, id) => db.prepare(SEL + 'id = ?').bind(id).first();
const byCard = (db, n) => db.prepare(SEL + 'card_no = ?').bind(n).first();
const byPhone = (db, p) => db.prepare(SEL + 'phone = ?').bind(p).first();

async function nextCardNo(db) {
  const row = await db.prepare(
    'UPDATE counters SET value = value + 1 WHERE name = ? RETURNING value')
    .bind('card_no').first();
  return 'LP-' + String(row.value).padStart(5, '0');
}

async function createClient(db, { phone, firstName, lastName, email, shopifyId, source, birthday }) {
  const id = uid();
  const cardNo = await nextCardNo(db);
  await db.prepare(
    `INSERT INTO clients (id, card_no, first_name, last_name, phone, email,
                          shopify_customer_id, source, birthday)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, cardNo, firstName || '', lastName || '', phone, email || null,
          shopifyId || null, source || 'boutique', birthday || null)
    .run();
  return byId(db, id);
}

const pub = async (env, c) => c && ({
  id: c.id, cardNo: c.card_no, firstName: c.first_name, lastName: c.last_name,
  phone: c.phone, email: c.email, stamps: c.stamps, cycles: c.cycles,
  giftsClaimed: (() => { try { return JSON.parse(c.gifts_claimed || '{}'); } catch (e) { return {}; } })(),
  spent12m: c.spent_12m, birthday: c.birthday, source: c.source,
  lastVisit: c.last_visit, createdAt: c.created_at,
  shopifyCustomerId: c.shopify_customer_id,
  token: c.card_no + '.' + await cardToken(env, c.card_no),
});

/* ---------- Les routes --------------------------------------------------- */

const routes = {

  /* --- console boutique --- */

  async 'boutique/login'(env, body) {
    await new Promise((r) => setTimeout(r, 200));       // temps de réponse constant
    if (!env.BOUTIQUE_PIN) return fail(env, 'Code de boutique non configuré.', 500);
    if (!same(String(body.pin ?? ''), env.BOUTIQUE_PIN)) return fail(env, 'Code incorrect.', 401);
    return json(env, { ok: true, token: await issueBoutique(env) });
  },

  async 'client/get'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const c = await byCard(db, String(body.cardNo || ''));
    if (!c) return fail(env, 'Carte inconnue.', 404);
    return json(env, { ok: true, client: await pub(env, c) });
  },

  async 'client/search'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const q = String(body.q ?? '').trim();
    if (!q) {
      const { results } = await db.prepare(
        'SELECT * FROM clients ORDER BY last_visit DESC NULLS LAST LIMIT 40').all();
      return json(env, { ok: true, clients: await Promise.all(results.map((c) => pub(env, c))) });
    }
    const like = '%' + q.replace(/[%_]/g, '') + '%';
    const digits = q.replace(/\D/g, '');
    const phone = normPhone(q);
    const { results } = await db.prepare(
      `SELECT * FROM clients
        WHERE first_name LIKE ?1 COLLATE NOCASE
           OR last_name  LIKE ?1 COLLATE NOCASE
           OR card_no    LIKE ?1 COLLATE NOCASE
           OR email      LIKE ?1 COLLATE NOCASE
           OR phone = ?2
           OR (length(?3) >= 4 AND phone LIKE '%' || ?3 || '%')
        LIMIT 40`)
      .bind(like, phone || '', digits).all();
    return json(env, { ok: true, clients: await Promise.all(results.map((c) => pub(env, c))) });
  },

  async 'client/create'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const phone = normPhone(body.phone);
    if (!phone) return fail(env, 'Numéro de téléphone invalide.');

    const exist = await byPhone(db, phone);
    if (exist) return json(env, { ok: true, client: await pub(env, exist), existing: true });

    const shopifyId = await findShopifyCustomer(env, body.email || null, phone);
    const c = await createClient(db, {
      phone, firstName: body.firstName, lastName: body.lastName,
      email: body.email, shopifyId, source: 'boutique',
      birthday: normBirthday(body.birthday),
    });
    await mirror(env, c);
    return json(env, { ok: true, client: await pub(env, c) });
  },

  async 'stamp/add'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const c = await byId(db, String(body.clientId || ''));
    if (!c) return fail(env, 'Client introuvable.', 404);
    if (c.stamps >= RULES.stampsPerCard) {
      return fail(env, 'Carte complète : remettez le cadeau avant de la relancer.');
    }
    const amount = Number(body.amount || 0);

    // Le garde-fou « AND stamps = ? » empêche le double-clic en caisse.
    const upd = await db.prepare(
      `UPDATE clients
          SET stamps = stamps + 1, last_visit = ?, spent_12m = spent_12m + ?, updated_at = ?
        WHERE id = ? AND stamps = ?`)
      .bind(nowISO(), amount, nowISO(), c.id, c.stamps).run();
    if (!upd.meta.changes) return fail(env, 'Tampon déjà enregistré, rafraîchissez la fiche.', 409);

    await db.prepare(
      `INSERT INTO movements (id, client_id, delta, source, ref, amount)
       VALUES (?, ?, 1, ?, ?, ?)`)
      .bind(uid(), c.id, body.source || 'boutique', body.ref || 'Ticket boutique', amount).run();

    const after = await byId(db, c.id);
    await mirror(env, after);
    return json(env, { ok: true, client: await pub(env, after), gifts: giftsDue(after) });
  },

  async 'stamp/remove'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const c = await byId(db, String(body.clientId || ''));
    if (!c) return fail(env, 'Client introuvable.', 404);
    if (c.stamps < 1) return fail(env, 'Rien à retirer.');

    const upd = await db.prepare(
      'UPDATE clients SET stamps = stamps - 1, updated_at = ? WHERE id = ? AND stamps = ?')
      .bind(nowISO(), c.id, c.stamps).run();
    if (!upd.meta.changes) return fail(env, 'Fiche modifiée entre-temps, rafraîchissez.', 409);

    await db.prepare(
      `INSERT INTO movements (id, client_id, delta, source, ref)
       VALUES (?, ?, -1, 'correction', 'Correction')`).bind(uid(), c.id).run();

    const after = await byId(db, c.id);
    await mirror(env, after);
    return json(env, { ok: true, client: await pub(env, after) });
  },

  async 'gift/claim'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const key = String(body.giftKey || '');
    if (!['dix_ml', 'grand_format'].includes(key)) return fail(env, 'Cadeau inconnu.');

    const c = await byId(db, String(body.clientId || ''));
    if (!c) return fail(env, 'Client introuvable.', 404);

    const need = key === 'dix_ml' ? 6 : RULES.stampsPerCard;
    if (c.stamps < need) return fail(env, `Il faut ${need} tampons pour ce cadeau.`);

    let claimed = {};
    try { claimed = JSON.parse(c.gifts_claimed || '{}'); } catch (e) { claimed = {}; }
    if (claimed[key]) return fail(env, 'Cadeau déjà remis.');
    claimed[key] = new Date().toISOString();

    if (key === 'grand_format') {
      await db.prepare(
        `UPDATE clients SET stamps = 0, cycles = cycles + 1,
                gifts_claimed = '{}', updated_at = ? WHERE id = ?`)
        .bind(nowISO(), c.id).run();
    } else {
      await db.prepare('UPDATE clients SET gifts_claimed = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(claimed), nowISO(), c.id).run();
    }

    await db.prepare(
      `INSERT INTO movements (id, client_id, delta, source, ref) VALUES (?, ?, 0, 'cadeau', ?)`)
      .bind(uid(), c.id, key === 'dix_ml' ? '10 ml offert remis' : 'Remise grand format accordée').run();

    const after = await byId(db, c.id);
    await mirror(env, after);
    return json(env, { ok: true, client: await pub(env, after) });
  },

  async 'stats'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const one = async (sql) => (await db.prepare(sql).first())?.n ?? 0;
    return json(env, { ok: true, stats: {
      members: await one('SELECT COUNT(*) AS n FROM clients'),
      stampsMonth: await one(
        "SELECT COUNT(*) AS n FROM movements WHERE delta > 0 AND at > datetime('now','-31 days')"),
      giftsPending: await one(
        `SELECT COUNT(*) AS n FROM clients
          WHERE (stamps >= 6  AND json_extract(gifts_claimed,'$.dix_ml') IS NULL)
             OR (stamps >= 12 AND json_extract(gifts_claimed,'$.grand_format') IS NULL)`),
      active: await one(
        "SELECT COUNT(*) AS n FROM clients WHERE last_visit > datetime('now','-90 days')"),
    } });
  },

  async 'today'(env, body, req, db) {
    if (!await checkBoutique(env, req)) return fail(env, 'Console non authentifiée.', 401);
    const { results } = await db.prepare(
      `SELECT m.*, c.card_no, c.first_name, c.last_name, c.phone, c.stamps
         FROM movements m JOIN clients c ON c.id = m.client_id
        WHERE m.at >= date('now') ORDER BY m.at DESC LIMIT 100`).all();
    const jour = new Date();
    const jm = String(jour.getDate()).padStart(2, '0') + '/'
             + String(jour.getMonth() + 1).padStart(2, '0');
    const anniv = await db.prepare(
      'SELECT card_no, first_name, last_name, phone FROM clients WHERE birthday = ? LIMIT 50')
      .bind(jm).all();
    return json(env, { ok: true, movements: results.map((m) => ({
      id: m.id, delta: m.delta, source: m.source, ref: m.ref, amount: m.amount, at: m.at,
      client: { cardNo: m.card_no, firstName: m.first_name, lastName: m.last_name,
                phone: m.phone, stamps: m.stamps },
    })), anniversaires: (anniv.results || []).map((c) => ({
      cardNo: c.card_no, firstName: c.first_name, lastName: c.last_name, phone: c.phone,
    })) });
  },

  /* --- espace client --- */

  // Création de carte par le client lui-même (QR du site ou de la boutique).
  async 'client/signup'(env, body, req, db) {
    await new Promise((r) => setTimeout(r, 200));
    const phone = normPhone(body.phone);
    if (!phone) return fail(env, 'Numéro de téléphone invalide.');
    const firstName = String(body.firstName || '').trim().slice(0, 60);
    if (firstName.length < 2) return fail(env, 'Indiquez votre prénom.');
    const lastName = String(body.lastName || '').trim().slice(0, 60);
    const email = String(body.email || '').trim().slice(0, 120) || null;

    const exist = await byPhone(db, phone);
    if (exist) {
      return json(env, { ok: false, needsRecover: true,
        error: 'Une carte existe déjà avec ce numéro. Retrouvez-la avec votre numéro de carte.' }, 409);
    }
    const shopifyId = await findShopifyCustomer(env, email, phone);
    const c = await createClient(db, {
      phone, firstName, lastName, email, shopifyId, source: 'app',
      birthday: normBirthday(body.birthday),
    });
    await mirror(env, c);
    return json(env, { ok: true, client: await pub(env, c) });
  },

  // Retrouver sa carte : numéro de carte + numéro de téléphone.
  async 'client/recover'(env, body, req, db) {
    await new Promise((r) => setTimeout(r, 400));      // freine les essais en série
    const cardNo = String(body.cardNo || '').trim().toUpperCase();
    const phone = normPhone(body.phone);
    if (!cardNo || !phone) return fail(env, 'Numéro de carte et téléphone demandés.');
    const c = await byCard(db, cardNo);
    if (!c || c.phone !== phone) return fail(env, 'Carte introuvable avec ces informations.', 404);
    return json(env, { ok: true, client: await pub(env, c) });
  },


  // Renseigner la date de naissance après coup : par le client (jeton de
  // carte) ou par la console. Le client ne peut la poser qu'une fois.
  async 'client/birthday'(env, body, req, db) {
    const bd = normBirthday(body.birthday);
    if (!bd) return fail(env, 'Date invalide. Attendu : jour et mois.');
    let c = null;
    let parLaBoutique = false;
    const cardNo = await checkCard(env, req);
    if (cardNo) {
      c = await byCard(db, cardNo);
    } else if (await checkBoutique(env, req)) {
      c = await byId(db, String(body.clientId || ''));
      parLaBoutique = true;
    } else {
      return fail(env, 'Carte non authentifiée.', 401);
    }
    if (!c) return fail(env, 'Carte inconnue.', 404);
    if (c.birthday && !parLaBoutique) {
      return fail(env, 'Votre date est déjà enregistrée. La boutique peut la corriger.');
    }
    await db.prepare(
      "UPDATE clients SET birthday = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(bd, c.id).run();
    return json(env, { ok: true, client: await pub(env, await byId(db, c.id)) });
  },

  // Ouvre la carte à partir du jeton personnel (QR, ou lien reçu par e-mail).
  async 'client/open'(env, body, req, db) {
    const tok = String(body.token || '');
    const [cardNo, sig] = tok.split('.');
    if (!cardNo || !sig || !same(sig, await cardToken(env, cardNo))) {
      return fail(env, 'Lien de carte invalide.', 401);
    }
    const c = await byCard(db, cardNo);
    if (!c) return fail(env, 'Carte inconnue.', 404);
    return json(env, { ok: true, client: await pub(env, c) });
  },

  // Historique : lisible par le client (jeton de carte) ou par la console.
  async 'client/movements'(env, body, req, db) {
    let c = null;
    const cardNo = await checkCard(env, req);
    if (cardNo) c = await byCard(db, cardNo);
    else if (await checkBoutique(env, req)) c = await byId(db, String(body.clientId || ''));
    else return fail(env, 'Carte non authentifiée.', 401);
    if (!c) return fail(env, 'Carte inconnue.', 404);
    const { results } = await db.prepare(
      'SELECT * FROM movements WHERE client_id = ? ORDER BY at DESC LIMIT ?')
      .bind(c.id, Math.min(Number(body.limit || 20), 50)).all();
    return json(env, { ok: true, movements: results.map((m) => ({
      id: m.id, clientId: m.client_id, delta: m.delta, source: m.source,
      ref: m.ref, amount: m.amount, at: m.at,
    })) });
  },
};

/* ---------- Webhook Shopify : une commande payée vaut un tampon ---------- */

async function orderPaid(env, db, req) {
  const raw = await req.text();
  const header = req.headers.get('x-shopify-hmac-sha256') || '';
  const secret = env.SHOPIFY_WEBHOOK_SECRET || '';
  if (!secret) return new Response('non configuré', { status: 500 });

  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(raw));
  const mine = btoa(String.fromCharCode(...new Uint8Array(sig)));
  if (!same(mine, header)) return new Response('signature invalide', { status: 401 });

  let order;
  try { order = JSON.parse(raw); } catch (e) { return new Response('json', { status: 400 }); }

  const total = Number(order.current_total_price ?? order.total_price ?? 0);
  if (total < RULES.minAmount) return new Response('montant sous le seuil', { status: 200 });

  const email = String(order.email || order.customer?.email || '').trim().toLowerCase();
  const phone = normPhone(order.phone || order.customer?.phone || order.shipping_address?.phone);
  const shopifyId = order.customer?.id ?? null;

  let c = null;
  if (shopifyId) c = await db.prepare(SEL + 'shopify_customer_id = ?').bind(shopifyId).first();
  if (!c && email) c = await db.prepare(SEL + 'email = ? COLLATE NOCASE').bind(email).first();
  if (!c && phone) c = await byPhone(db, phone);

  if (!c) {
    if (!email && !phone) return new Response('ni e-mail ni téléphone', { status: 200 });
    c = await createClient(db, {
      phone: phone || ('+000' + String(shopifyId ?? Date.now()).slice(-9)),
      firstName: order.customer?.first_name, lastName: order.customer?.last_name,
      email, shopifyId, source: 'web',
    });
  } else if (shopifyId && !c.shopify_customer_id) {
    await db.prepare('UPDATE clients SET shopify_customer_id = ? WHERE id = ?')
      .bind(shopifyId, c.id).run();
  }

  if (c.stamps >= RULES.stampsPerCard) return new Response('carte complète', { status: 200 });

  // L'index unique refuse un second crédit pour la même commande.
  try {
    await db.prepare(
      `INSERT INTO movements (id, client_id, delta, source, ref, amount, shopify_order_id)
       VALUES (?, ?, 1, 'web', ?, ?, ?)`)
      .bind(uid(), c.id, 'Commande n° ' + (order.order_number ?? order.name ?? ''),
            total, order.id).run();
  } catch (e) {
    return new Response('commande déjà créditée', { status: 200 });
  }

  await db.prepare(
    `UPDATE clients SET stamps = stamps + 1, last_visit = ?, spent_12m = spent_12m + ?,
            updated_at = ? WHERE id = ?`)
    .bind(nowISO(), total, nowISO(), c.id).run();

  await mirror(env, await byId(db, c.id));
  return new Response('ok', { status: 200 });
}

/* ---------- Entrée ------------------------------------------------------- */

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/+|\/+$/g, '');

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });

    if (path === 'api/shopify/order-paid' && req.method === 'POST') {
      try { return await orderPaid(env, env.DB, req); }
      catch (e) { return new Response('erreur: ' + e.message, { status: 500 }); }
    }

    // L'application elle-même, servie par le serveur : une seule origine.
    if ((path === '' || path === 'index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      return new Response(req.method === 'HEAD' ? null : APP, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'strict-origin-when-cross-origin',
        },
      });
    }

    if (path === 'api/sante') {
      return json(env, { ok: true, service: 'carte-passionnez', heure: new Date().toISOString() });
    }

    if (!path.startsWith('api/') || req.method !== 'POST') {
      return new Response('Carte Passionnez — serveur', {
        status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    const name = path.slice(4);
    const route = routes[name];
    if (!route) return fail(env, 'Route inconnue : ' + name, 404);

    let body = {};
    try { body = await req.json(); } catch (e) { body = {}; }

    try {
      return await route(env, body, req, env.DB);
    } catch (e) {
      return fail(env, 'Erreur serveur : ' + e.message, 500);
    }
  },
};
