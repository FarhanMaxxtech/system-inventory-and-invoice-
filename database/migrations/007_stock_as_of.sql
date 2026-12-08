-- Stock on hand "as of" a past date: remember each item's average cost just before every stock movement,
-- so the valuation report can rebuild the cost exactly for any date from now on.
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS avg_cost_before NUMERIC(14,4);
CREATE INDEX IF NOT EXISTS stock_movements_item_created_idx ON stock_movements (item_id, created_at);
