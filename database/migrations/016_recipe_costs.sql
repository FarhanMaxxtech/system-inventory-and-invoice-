-- Recipes from the stock list: how much is in one stock unit, and a record of what each menu item costs.
-- Additive only.

-- One stock unit holds recipe_per_unit of recipe_unit (e.g. 1 pack of tea mix = 1000 g).
-- Empty means recipes use the stock unit itself.
ALTER TABLE items ADD COLUMN IF NOT EXISTS recipe_unit TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS recipe_per_unit NUMERIC(12,3) CHECK (recipe_per_unit > 0);

-- true: qty is in the item's recipe_unit (g, ml...). false: qty is in the item's stock unit.
ALTER TABLE recipe_lines ADD COLUMN IF NOT EXISTS in_recipe_unit BOOLEAN NOT NULL DEFAULT false;

-- One row each time a menu item's cost changes (recipe saved, ingredient price changed, delivery at a new price).
CREATE TABLE IF NOT EXISTS menu_costs (
  id             SERIAL PRIMARY KEY,
  menu_item_id   INTEGER NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  cost           NUMERIC(14,4) NOT NULL,
  price          NUMERIC(10,2) NOT NULL,
  recipe_version INTEGER NOT NULL,
  reason         TEXT NOT NULL,
  username       TEXT,
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS menu_costs_item_idx ON menu_costs (menu_item_id, id DESC);
