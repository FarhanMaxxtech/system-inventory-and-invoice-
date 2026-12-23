// Recipes: find the version in force, cost it from current ingredient prices, and record cost changes.
const { withTransaction } = require("../db");
const { round2, round4 } = require("./core");

const TODAY = "(now() AT TIME ZONE 'Asia/Kuala_Lumpur')::date";

/**
 * Every recipe in force on `date` (default today, Malaysia time), costed. Three queries however many
 * recipes there are. `book.get(kind, id)` gives one recipe or null; `book.itemCost(item)` the cost of
 * one stock unit of an item as { avg, last, missing }.
 */
async function recipeBook(db, date = null) {
  const { rows: recipes } = await db.query(
    `SELECT DISTINCT ON (menu_item_id, prep_item_id) * FROM recipes
     WHERE effective_from <= COALESCE($1::date, ${TODAY})
     ORDER BY menu_item_id, prep_item_id, effective_from DESC, version DESC`,
    [date]
  );
  const { rows: lines } = await db.query(
    `SELECT l.*, i.name AS item_name, i.unit AS stock_unit, i.recipe_unit, i.recipe_per_unit, i.avg_cost, i.last_cost,
            i.qty AS in_stock, i.item_type
     FROM recipe_lines l JOIN items i ON i.id = l.item_id WHERE l.recipe_id = ANY($1::int[]) ORDER BY l.id`,
    [recipes.map((r) => r.id)]
  );
  const linesOf = new Map(recipes.map((r) => [r.id, []]));
  for (const l of lines) linesOf.get(l.recipe_id).push(l);
  const byKey = new Map(recipes.map((r) => [r.menu_item_id ? `menu:${r.menu_item_id}` : `prep:${r.prep_item_id}`, r]));
  const costed = new Map();
  const busy = new Set();

  // A prep item that has never been made into stock has no price of its own: use its recipe.
  function itemCost({ id, name, item_type, avg_cost, last_cost }) {
    if (avg_cost > 0) return { avg: avg_cost, last: last_cost || avg_cost, missing: [] };
    if (item_type === "prep" && !busy.has(`prep:${id}`)) {
      const r = get("prep", id);
      if (r) return { avg: r.unit_cost, last: r.unit_cost_at_last_price, missing: r.missing };
    }
    return { avg: 0, last: last_cost || 0, missing: [name] };
  }

  function get(kind, id) {
    const key = `${kind}:${id}`;
    if (costed.has(key)) return costed.get(key);
    const found = byKey.get(key);
    if (!found) return null;
    busy.add(key);
    const r = { ...found };
    const missing = new Set();
    let batch = 0;
    let batchLast = 0;
    r.lines = linesOf.get(r.id).map((l) => {
      const per = l.in_recipe_unit ? l.recipe_per_unit || 1 : 1;
      const gross = l.qty / (1 - (l.waste_pct || 0) / 100); // allow for trimming / melting / prep loss
      const price = itemCost({ id: l.item_id, name: l.item_name, item_type: l.item_type, avg_cost: l.avg_cost, last_cost: l.last_cost });
      price.missing.forEach((m) => missing.add(m));
      const cost = (gross / per) * price.avg;
      const costLast = (gross / per) * price.last;
      batch += cost;
      batchLast += costLast;
      return {
        ...l,
        unit: l.in_recipe_unit ? l.recipe_unit : l.stock_unit,
        gross_qty: round4(gross), // in the line's own unit
        stock_qty: gross / per, // in stock units
        cost: round4(cost),
        cost_at_last_price: round4(costLast),
        no_price: price.missing.length > 0,
      };
    });
    r.batch_cost = round4(batch);
    r.unit_cost = round4(batch / r.yield_qty);
    r.unit_cost_at_last_price = round4(batchLast / r.yield_qty);
    r.missing = [...missing]; // ingredients without a price: the cost is not complete until they have one
    busy.delete(key);
    costed.set(key, r);
    return r;
  }

  return { get, itemCost };
}

/** Current recipe (newest version effective on `date`) with its lines, or null. */
async function currentRecipe(db, kind, id, date = null) {
  return (await recipeBook(db, date)).get(kind, id);
}

/** Write a menu_costs row for each menu item whose cost is no longer the last one recorded. */
async function recordCosts(reason, username) {
  return withTransaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(727275)");
    const { rows: items } = await db.query(
      `SELECT m.id, m.price, (SELECT c.cost FROM menu_costs c WHERE c.menu_item_id = m.id ORDER BY c.id DESC LIMIT 1) AS last
       FROM menu_items m WHERE m.active AND EXISTS (SELECT 1 FROM recipes r WHERE r.menu_item_id = m.id)`
    );
    if (!items.length) return 0;
    const book = await recipeBook(db);
    const changed = items
      .map((m) => ({ ...m, r: book.get("menu", m.id) }))
      .filter((m) => m.r && !m.r.missing.length && (m.last == null || round2(m.r.unit_cost) !== round2(m.last)));
    if (!changed.length) return 0;
    await db.query(
      `INSERT INTO menu_costs (menu_item_id, cost, price, recipe_version, reason, username)
       SELECT v.id, v.cost, v.price, v.version, $5, $6 FROM unnest($1::int[], $2::numeric[], $3::numeric[], $4::int[]) AS v(id, cost, price, version)`,
      [changed.map((m) => m.id), changed.map((m) => m.r.unit_cost), changed.map((m) => m.price), changed.map((m) => m.r.version), reason, username || null]
    );
    return changed.length;
  });
}

/** Same, without making the person wait: for deliveries, invoices and stock edits. */
function recordCostsLater(reason, username) {
  recordCosts(reason, username).catch((e) => console.error("Could not record menu costs:", e.message));
}

module.exports = { recipeBook, currentRecipe, recordCosts, recordCostsLater, TODAY };
