// The stock ledger. Every quantity change goes through moveStock so that the item's quantity,
// its weighted-average cost and the immutable stock_movements log always agree.
const { HttpError, round2, round4 } = require("./core");

const WASTE_REASONS = ["waste", "spoilage", "breakage", "spillage", "expired", "prep_loss", "complimentary"];
const OUT_REASONS = ["out", "issue", "staff_meal", "sampling", "event", "cleaning", "transfer_out", ...WASTE_REASONS];
const IN_REASONS = ["in", "receive", "return", "transfer_in"];
const SYSTEM_REASONS = ["initial", "correction", "count", "invoice", "adjust", "supply"];
const ALL_REASONS = [...IN_REASONS, ...OUT_REASONS, ...SYSTEM_REASONS];

const ITEM_COLUMNS = `id, cat, name, unit, qty, min, exp, sku, item_type, supplier_id, location, purchase_unit,
  units_per_purchase, recipe_unit, recipe_per_unit, last_cost, avg_cost, max_qty, reorder_qty, lead_time_days, batch, notes, active, updated_at`;

/**
 * Change an item's stock and write a ledger entry.
 * opts: reason, note, username, unitCost (for stock coming in), department, refType, refId, batch, exp
 */
async function moveStock(db, itemId, change, opts = {}) {
  change = round2(change);
  if (!change) throw new HttpError(400, "change cannot be zero");
  const { rows: found } = await db.query("SELECT * FROM items WHERE id = $1 FOR UPDATE", [itemId]);
  const before = found[0];
  if (!before) throw new HttpError(404, "Item not found");
  const qty = round2(before.qty + change);
  if (qty < 0) throw new HttpError(400, `Only ${before.qty} ${before.unit} of ${before.name} in stock`);

  let avg = before.avg_cost;
  let last = before.last_cost;
  let unitCost = before.avg_cost;
  if (change > 0 && opts.unitCost != null && opts.unitCost >= 0) {
    unitCost = round4(opts.unitCost);
    last = unitCost;
    avg = before.qty > 0 && before.avg_cost > 0 ? round4((before.qty * before.avg_cost + change * unitCost) / qty) : unitCost;
  }

  const setExp = opts.exp && change > 0 ? opts.exp : null;
  const { rows } = await db.query(
    `UPDATE items SET qty = $1, avg_cost = $2, last_cost = $3, exp = COALESCE($4, exp),
            batch = COALESCE($5, batch), updated_at = now()
     WHERE id = $6 RETURNING ${ITEM_COLUMNS}`,
    [qty, avg, last, setExp, change > 0 ? opts.batch || null : null, itemId]
  );
  await db.query(
    `INSERT INTO stock_movements (item_id, item_name, change, qty_after, reason, note, username,
       unit_cost, value, department, ref_type, ref_id, batch, exp, avg_cost_before)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      itemId, before.name, change, qty, opts.reason || (change > 0 ? "in" : "out"), opts.note || null,
      opts.username || null, unitCost, round2(change * unitCost), opts.department || null,
      opts.refType || null, opts.refId || null, opts.batch || null, opts.exp || null, before.avg_cost,
    ]
  );
  return rows[0];
}

const TZ = "Asia/Kuala_Lumpur";

/**
 * Active items with their quantity and average cost as they stood at the end of `date` (YYYY-MM-DD,
 * Malaysia time). Works backwards from today's figures through every stock movement made after that
 * day, and through manual average-cost edits from the audit log. Items added after that day are left out.
 * Movements written since migration 007 carry avg_cost_before, which makes the cost exact; for older
 * ones the cost before a movement is worked out from its unit cost (exact for stock going out).
 */
async function stockAsOf(db, date) {
  const { rows: [{ cutoff, past }] } = await db.query(
    `SELECT (($1::date + 1)::timestamp AT TIME ZONE '${TZ}') AS cutoff,
            $1::date < (now() AT TIME ZONE '${TZ}')::date AS past`,
    [date]
  );
  const { rows: items } = await db.query(
    `SELECT i.id, i.cat, i.name, i.sku, i.location, i.qty, i.unit, i.batch, i.exp, i.avg_cost, s.name AS supplier
     FROM items i LEFT JOIN suppliers s ON s.id = i.supplier_id
     WHERE i.active AND i.created_at < $1 ORDER BY i.cat, i.name`,
    [cutoff]
  );
  if (!past) return items;

  const [{ rows: moves }, { rows: edits }] = await Promise.all([
    db.query(
      `SELECT item_id, change, qty_after, unit_cost, avg_cost_before, created_at AS at, id
       FROM stock_movements WHERE created_at >= $1 AND item_id IS NOT NULL`,
      [cutoff]
    ),
    db.query(
      `SELECT entity_id::int AS item_id, at, id, (details->'changes'->'avg_cost'->>'from')::numeric AS avg_from
       FROM audit_log WHERE entity = 'item' AND action = 'item.update' AND at >= $1 AND details->'changes' ? 'avg_cost'`,
      [cutoff]
    ),
  ]);
  // Newest first; for the same moment, undo the cost edit before the movement it was saved with.
  const events = new Map();
  for (const m of moves) (events.get(m.item_id) || events.set(m.item_id, []).get(m.item_id)).push({ ...m, kind: 1 });
  for (const e of edits) (events.get(e.item_id) || events.set(e.item_id, []).get(e.item_id)).push({ ...e, kind: 0 });

  return items.map((item) => {
    const list = (events.get(item.id) || []).sort((a, b) => b.at - a.at || a.kind - b.kind || b.id - a.id);
    let qty = item.qty;
    let avg = item.avg_cost;
    for (const ev of list) {
      if (!ev.kind) {
        if (ev.avg_from != null) avg = ev.avg_from;
        continue;
      }
      const before = round2(ev.qty_after - ev.change);
      if (ev.avg_cost_before != null) avg = ev.avg_cost_before;
      else if (ev.unit_cost != null) {
        if (ev.change < 0) avg = ev.unit_cost; // stock going out is costed at the average just before it
        else if (before > 0) avg = Math.max(0, round4((ev.qty_after * avg - ev.change * ev.unit_cost) / before));
      }
      qty = Math.max(0, before);
    }
    return { ...item, qty, avg_cost: avg };
  });
}

module.exports = { moveStock, stockAsOf, WASTE_REASONS, OUT_REASONS, IN_REASONS, ALL_REASONS, ITEM_COLUMNS };
