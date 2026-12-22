-- Cup supply: the cafe sells cups and lids to other shops. Additive only.

-- Which stock items are sold to shops, and the normal price for one (one = one of what the Stock page counts).
CREATE TABLE IF NOT EXISTS supply_products (
  item_id INTEGER PRIMARY KEY REFERENCES items(id),
  price   NUMERIC(12,2) CHECK (price >= 0),
  active  BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS supply_shops (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  contact    TEXT,
  address    TEXT,
  terms_days INTEGER NOT NULL DEFAULT 0 CHECK (terms_days BETWEEN 0 AND 365),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS supply_shops_name_uniq ON supply_shops (lower(name));

CREATE TABLE IF NOT EXISTS supply_shop_prices (
  shop_id INTEGER NOT NULL REFERENCES supply_shops(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id),
  price   NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (shop_id, item_id)
);

CREATE TABLE IF NOT EXISTS supply_orders (
  id           SERIAL PRIMARY KEY,
  shop_id      INTEGER NOT NULL REFERENCES supply_shops(id),
  order_date   DATE NOT NULL,
  due_date     DATE NOT NULL,
  delivered_on DATE,
  pay_by       DATE,
  cancelled    BOOLEAN NOT NULL DEFAULT false,
  total        NUMERIC(14,2) NOT NULL DEFAULT 0,
  note         TEXT,
  document_id  INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  created_by   TEXT,
  delivered_by TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supply_orders_shop_idx ON supply_orders (shop_id, delivered_on);

-- Name, price and cost are copied in, so later changes don't alter old orders.
CREATE TABLE IF NOT EXISTS supply_order_lines (
  id        SERIAL PRIMARY KEY,
  order_id  INTEGER NOT NULL REFERENCES supply_orders(id) ON DELETE CASCADE,
  item_id   INTEGER NOT NULL REFERENCES items(id),
  item_name TEXT NOT NULL,
  qty       NUMERIC(12,2) NOT NULL CHECK (qty > 0),
  price     NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  unit_cost NUMERIC(14,4),
  UNIQUE (order_id, item_id)
);

-- Money received from a shop. It is also a "money in" line in Cash flow, once accounts are set up there.
CREATE TABLE IF NOT EXISTS supply_payments (
  id            SERIAL PRIMARY KEY,
  shop_id       INTEGER NOT NULL REFERENCES supply_shops(id),
  paid_on       DATE NOT NULL,
  amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  cash_entry_id INTEGER REFERENCES cash_entries(id),
  document_id   INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supply_payments_shop_idx ON supply_payments (shop_id);
CREATE UNIQUE INDEX IF NOT EXISTS supply_payments_entry_uniq ON supply_payments (cash_entry_id);

-- Start the list with the cups and their lids already in stock; the owner fills in the selling prices.
INSERT INTO supply_products (item_id)
SELECT id FROM items WHERE active AND cat ILIKE '%plastic%' AND name ~* '\m(cup|lid)s?\M'
ON CONFLICT DO NOTHING;
