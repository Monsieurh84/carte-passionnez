-- ===========================================================================
-- Carte Passionnez — base de données (Cloudflare D1, SQLite)
-- À coller une fois dans la console D1 du tableau de bord Cloudflare.
-- ===========================================================================

-- --------------------------------------------------------------------------
-- Les clients de la carte
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS clients (
  id                  TEXT PRIMARY KEY,
  card_no             TEXT NOT NULL UNIQUE,          -- LP-00001
  first_name          TEXT NOT NULL DEFAULT '',
  last_name           TEXT NOT NULL DEFAULT '',
  phone               TEXT NOT NULL UNIQUE,          -- +33XXXXXXXXX
  email               TEXT,
  shopify_customer_id INTEGER UNIQUE,
  stamps              INTEGER NOT NULL DEFAULT 0 CHECK (stamps >= 0),
  cycles              INTEGER NOT NULL DEFAULT 0,
  gifts_claimed       TEXT    NOT NULL DEFAULT '{}', -- json
  spent_12m           REAL    NOT NULL DEFAULT 0,
  birthday            TEXT,                          -- « 14/01 »
  source              TEXT    NOT NULL DEFAULT 'boutique',
  last_visit          TEXT,
  created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS clients_email_idx  ON clients (email);
CREATE INDEX IF NOT EXISTS clients_name_idx   ON clients (last_name, first_name);
CREATE INDEX IF NOT EXISTS clients_visit_idx  ON clients (last_visit DESC);

-- --------------------------------------------------------------------------
-- Le registre des mouvements : la vérité sur chaque tampon
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS movements (
  id               TEXT PRIMARY KEY,
  client_id        TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  delta            INTEGER NOT NULL,                 -- +1, -1, 0 (cadeau)
  source           TEXT NOT NULL,                    -- boutique | web | correction | cadeau
  ref              TEXT NOT NULL DEFAULT '',
  amount           REAL NOT NULL DEFAULT 0,
  shopify_order_id INTEGER,                          -- anti-doublon côté site
  at               TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS movements_client_idx ON movements (client_id, at DESC);
CREATE INDEX IF NOT EXISTS movements_at_idx     ON movements (at DESC);

-- Une commande ne peut créditer qu'une seule fois, même si Shopify
-- renvoie son webhook plusieurs fois.
CREATE UNIQUE INDEX IF NOT EXISTS movements_order_uniq
  ON movements (shopify_order_id) WHERE shopify_order_id IS NOT NULL;

-- --------------------------------------------------------------------------
-- Numérotation des cartes : LP-00001, LP-00002, …
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

INSERT INTO counters (name, value) VALUES ('card_no', 600)
  ON CONFLICT (name) DO NOTHING;
