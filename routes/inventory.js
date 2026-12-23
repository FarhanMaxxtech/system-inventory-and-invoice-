// Items, stock in/out, stock history, backups and stock counts.
const express = require("express");
const { pool, withTransaction } = require("../db");
const {
  HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, getSettings, idParam,
} = require("../lib/core");
const { moveStock, ALL_REASONS, IN_REASONS, WASTE_REASONS, ITEM_COLUMNS } = require("../lib/stock");
const { recordCostsLater } = require("../lib/recipes");

const router = express.Router();
const EXPIRY_WARNING_DAYS = Number(process.env.EXPIRY_WARNING_DAYS) || 14;
const ITEM_TYPES = ["ingredient", "beverage", "packaging", "cleaning", "stationery", "equipment", "resale", "prep"];
const COST_FIELDS = ["last_cost", "avg_cost"];

function hideCosts(req, row) {
  if (can(req.user.role, "costs.view")) return row;
  const copy = { ...row };
  for (const f of COST_FIELDS) delete copy[f];
  return copy;
}

function itemInput(body, { partial = false } = {}) {
  const pick = (k, fn) => (body[k] === undefined ? undefined : fn(body[k]));
  const item = {
    cat: pick("cat", text),
    name: pick("name", text),
    unit: pick("unit", (v) => text(v) || "pcs"),
    qty: parseNumber(body.qty, "qty"),
    min: parseNumber(body.min, "min"),
    exp: parseDate(body.exp, "exp"),
    sku: pick("sku", textOrNull),
    item_type: pick("item_type", (v) => (ITEM_TYPES.includes(v) ? v : "ingredient")),
    supplier_id: body.supplier_id === undefined ? undefined : body.supplier_id ? Number(body.supplier_id) || null : null,
    location: pick("location", textOrNull),
    purchase_unit: pick("purchase_unit", textOrNull),
    units_per_purchase: parseNumber(body.units_per_purchase, "units_per_purchase", { decimals: 3 }),
    avg_cost: parseNumber(body.avg_cost, "cost", { decimals: 4 }),
    max_qty: body.max_qty === "" || body.max_qty === null ? null : parseNumber(body.max_qty, "max_qty"),
    reorder_qty: body.reorder_qty === "" || body.reorder_qty === null ? null : parseNumber(body.reorder_qty, "reorder_qty"),
    lead_time_days: body.lead_time_days === "" || body.lead_time_days === null ? null : parseNumber(body.lead_time_days, "lead_time_days", { decimals: 0 }),
    batch: pick("batch", textOrNull),
    notes: pick("notes", textOrNull),
  };
  if (item.units_per_purchase === 0) throw new HttpError(400, "units per purchase must be above zero");
  if (!partial || item.name !== undefined) {
    if (!item.name) throw new HttpError(400, "name is required");
  }
  if (!partial || item.cat !== undefined) {
    if (!item.cat) item.cat = "Others";
  }
  return item;
}

function uniqueViolation(err) {
  if (err.code === "23505") {
    return new HttpError(409, /sku/.test(err.constraint || "") ? "Another item already uses that SKU / barcode" : "An item with that name already exists in this category");
  }
  if (err.code === "23503") return new HttpError(400, "That supplier does not exist");
  return err;
}

// ---------- items ----------

router.get("/items", requirePerm("stock.view"), async (req, res) => {
  const archived = req.query.archived === "1";
  const { rows } = await pool.query(
    `SELECT ${ITEM_COLUMNS}, (SELECT name FROM suppliers s WHERE s.id = items.supplier_id) AS supplier_name
     FROM items WHERE active = $1 ORDER BY cat, name`,
    [!archived]
  );
  res.json(rows.map((r) => hideCosts(req, r)));
});

router.get("/summary", requirePerm("stock.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT
       count(*)::int                                              AS total,
       count(*) FILTER (WHERE qty = 0)::int                       AS out_of_stock,
       count(*) FILTER (WHERE qty > 0 AND qty <= min)::int        AS low_stock,
       count(*) FILTER (WHERE exp IS NOT NULL AND exp < current_date)::int AS expired,
       count(*) FILTER (WHERE exp IS NOT NULL AND exp >= current_date
                          AND exp <= current_date + $1::int)::int AS expiring_soon,
       count(DISTINCT cat)::int                                   AS categories,
       COALESCE(sum(qty * avg_cost), 0)::numeric(14,2)            AS stock_value
     FROM items WHERE active`,
    [EXPIRY_WARNING_DAYS]
  );
  const s = { ...rows[0], expiry_warning_days: EXPIRY_WARNING_DAYS };
  if (!can(req.user.role, "costs.view")) delete s.stock_value;
  res.json(s);
});

router.post("/items", requirePerm("items.edit"), async (req, res) => {
  const item = itemInput(req.body || {});
  const created = await withTransaction(async (db) => {
    const cost = item.avg_cost ?? 0;
    const { rows } = await db
      .query(
        `INSERT INTO items (cat, name, unit, qty, min, exp, sku, item_type, supplier_id, location, purchase_unit,
           units_per_purchase, last_cost, avg_cost, max_qty, reorder_qty, lead_time_days, batch, notes)
         VALUES ($1,$2,$3,0,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16,$17)
         RETURNING ${ITEM_COLUMNS}`,
        [
          item.cat, item.name, item.unit || "pcs", item.min ?? 5, item.exp ?? null, item.sku ?? null,
          item.item_type || "ingredient", item.supplier_id ?? null, item.location ?? null, item.purchase_unit ?? null,
          item.units_per_purchase ?? 1, cost, item.max_qty ?? null, item.reorder_qty ?? null,
          item.lead_time_days ?? null, item.batch ?? null, item.notes ?? null,
        ]
      )
      .catch((e) => Promise.reject(uniqueViolation(e)));
    let row = rows[0];
    if (item.qty > 0) {
      row = await moveStock(db, row.id, item.qty, {
        reason: "initial", note: "Opening balance", username: req.user.username, unitCost: cost,
      });
    }
    await audit(db, req.user, "item.create", "item", row.id, { name: row.name, qty: row.qty });
    return row;
  });
  res.status(201).json(hideCosts(req, created));
});

router.put("/items/:id", requirePerm("items.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const item = itemInput(req.body || {}, { partial: true });
  if (item.avg_cost !== undefined && !can(req.user.role, "costs.view")) delete item.avg_cost;

  const updated = await withTransaction(async (db) => {
    const { rows: found } = await db.query("SELECT * FROM items WHERE id = $1 FOR UPDATE", [id]);
    const before = found[0];
    if (!before) throw new HttpError(404, "Item not found");

    const fields = Object.keys(item).filter((k) => item[k] !== undefined && k !== "qty");
    const next = {};
    for (const k of fields) next[k] = item[k];
    if (next.avg_cost !== undefined && next.avg_cost !== before.avg_cost) next.last_cost = before.last_cost || next.avg_cost;
    if (fields.length) {
      const sets = Object.keys(next).map((k, i) => `${k} = $${i + 1}`);
      await db
        .query(`UPDATE items SET ${sets.join(", ")}, updated_at = now() WHERE id = $${sets.length + 1}`, [...Object.values(next), id])
        .catch((e) => Promise.reject(uniqueViolation(e)));
    }
    if (item.qty !== undefined && round2(item.qty - before.qty) !== 0) {
      await moveStock(db, id, item.qty - before.qty, { reason: "correction", note: "Edited quantity", username: req.user.username });
    }
    const changes = {};
    for (const k of Object.keys(next)) if (String(before[k] ?? "") !== String(next[k] ?? "")) changes[k] = { from: before[k], to: next[k] };
    if (item.qty !== undefined && item.qty !== before.qty) changes.qty = { from: before.qty, to: item.qty };
    if (Object.keys(changes).length) await audit(db, req.user, "item.update", "item", id, { name: before.name, changes });
    const { rows } = await db.query(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = $1`, [id]);
    return rows[0];
  });
  if (item.avg_cost !== undefined) recordCostsLater(`Price of ${updated.name} changed`, req.user.username);
  res.json(hideCosts(req, updated));
});

// Items are archived, not deleted, so their history stays intact. ?restore=1 brings one back.
router.delete("/items/:id", requirePerm("items.delete"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("UPDATE items SET active = false, updated_at = now() WHERE id = $1 AND active RETURNING name", [id]);
  if (!rows.length) throw new HttpError(404, "Item not found");
  await audit(null, req.user, "item.archive", "item", id, { name: rows[0].name });
  res.status(204).end();
});

router.post("/items/:id/restore", requirePerm("items.delete"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query(`UPDATE items SET active = true, updated_at = now() WHERE id = $1 RETURNING ${ITEM_COLUMNS}`, [id]);
  if (!rows.length) throw new HttpError(404, "Item not found");
  await audit(null, req.user, "item.restore", "item", id, { name: rows[0].name });
  res.json(hideCosts(req, rows[0]));
});

// Stock in / out. `change` is positive to add stock, negative to remove it.
router.post("/items/:id/adjust", requirePerm("stock.move"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const change = parseNumber(b.change, "change", { required: true, allowNegative: true });
  if (change === 0) throw new HttpError(400, "change cannot be zero");
  let reason = ALL_REASONS.includes(b.reason) ? b.reason : change > 0 ? "in" : "out";
  if (["initial", "count", "invoice", "supply"].includes(reason)) reason = change > 0 ? "in" : "out";
  if (IN_REASONS.includes(reason) && change < 0) throw new HttpError(400, "Stock in must be a positive amount");
  if (!IN_REASONS.includes(reason) && reason !== "correction" && reason !== "adjust" && change > 0) {
    throw new HttpError(400, "Stock out must be a negative amount");
  }
  if (reason === "correction" && !can(req.user.role, "items.edit")) throw new HttpError(403, "Only managers can correct stock");
  const unitCost = can(req.user.role, "costs.view") ? parseNumber(b.unit_cost, "unit cost", { decimals: 4 }) : undefined;

  const updated = await withTransaction((db) =>
    moveStock(db, id, change, {
      reason, note: text(b.note) || null, username: req.user.username, unitCost,
      department: text(b.department) || null, batch: text(b.batch) || null, exp: parseDate(b.exp, "exp") || null,
    })
  );
  if (unitCost !== undefined) recordCostsLater(`${updated.name} came in at a new price`, req.user.username);
  res.json(hideCosts(req, updated));
});

// ---------- history ----------

router.get("/movements", requirePerm("stock.view"), async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 1000);
  const params = [limit];
  const where = [];
  if (req.query.item_id) {
    params.push(Number(req.query.item_id));
    where.push(`item_id = $${params.length}`);
  }
  if (req.query.reason) {
    params.push(String(req.query.reason));
    where.push(`reason = $${params.length}`);
  }
  if (req.query.from) {
    params.push(parseDate(String(req.query.from)));
    where.push(`created_at >= $${params.length}::date`);
  }
  if (req.query.to) {
    params.push(parseDate(String(req.query.to)));
    where.push(`created_at < $${params.length}::date + 1`);
  }
  const { rows } = await pool.query(
    `SELECT id, item_id, item_name, change, qty_after, reason, note, username, unit_cost, value, department,
            ref_type, ref_id, created_at
     FROM stock_movements ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY created_at DESC, id DESC LIMIT $1`,
    params
  );
  res.json(can(req.user.role, "costs.view") ? rows : rows.map(({ unit_cost, value, ...r }) => r));
});

// ---------- backup ----------

router.get("/export", requirePerm("stock.view"), async (req, res) => {
  const { rows } = await pool.query(
    "SELECT cat, name, unit, qty, min, exp, sku, item_type, location, purchase_unit, units_per_purchase, avg_cost, reorder_qty, notes FROM items WHERE active ORDER BY cat, name"
  );
  const date = new Date().toISOString().slice(0, 10);
  res.set("Content-Disposition", `attachment; filename="stock-backup-${date}.json"`);
  res.json({ exported_at: new Date().toISOString(), items: rows.map((r) => hideCosts(req, r)) });
});

// Import a backup: items are matched by category + name; existing ones are updated.
// Quantity changes are written to the stock ledger so history stays complete.
router.post("/import", requirePerm("backup.import"), async (req, res) => {
  const list = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!list) throw new HttpError(400, "Backup must contain an items array");

  const result = await withTransaction(async (db) => {
    let created = 0;
    let updated = 0;
    for (const raw of list) {
      const item = itemInput({
        cat: raw.cat, name: raw.name, unit: raw.unit || "pcs", qty: raw.qty ?? 0, min: raw.min ?? 5, exp: raw.exp || null,
      });
      const { rows: found } = await db.query("SELECT id, qty FROM items WHERE lower(cat) = lower($1) AND lower(name) = lower($2)", [item.cat, item.name]);
      if (found.length) {
        const cur = found[0];
        await db.query("UPDATE items SET unit = $1, min = $2, exp = $3, active = true, updated_at = now() WHERE id = $4", [item.unit, item.min ?? 5, item.exp, cur.id]);
        if (round2((item.qty ?? 0) - cur.qty) !== 0) {
          await moveStock(db, cur.id, (item.qty ?? 0) - cur.qty, { reason: "correction", note: "Backup import", username: req.user.username });
        }
        updated++;
      } else {
        const { rows } = await db.query(
          "INSERT INTO items (cat, name, unit, qty, min, exp) VALUES ($1, $2, $3, 0, $4, $5) RETURNING id",
          [item.cat, item.name, item.unit, item.min ?? 5, item.exp]
        );
        if (item.qty > 0) await moveStock(db, rows[0].id, item.qty, { reason: "initial", note: "Backup import", username: req.user.username });
        created++;
      }
    }
    await audit(db, req.user, "backup.import", "item", null, { created, updated });
    return { created, updated };
  });
  res.json(result);
});

// ---------- stock counts ----------

router.get("/counts", requirePerm("counts.enter"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.*, count(l.id)::int AS lines, count(l.counted)::int AS counted_lines
     FROM stock_counts c LEFT JOIN stock_count_lines l ON l.count_id = c.id
     GROUP BY c.id ORDER BY c.created_at DESC LIMIT 100`
  );
  res.json(rows);
});

router.post("/counts", requirePerm("counts.enter"), async (req, res) => {
  const b = req.body || {};
  const category = text(b.category) || null;
  const location = text(b.location) || null;
  const name = text(b.name) || `Stock count ${new Date().toISOString().slice(0, 10)}${category ? " – " + category : ""}`;
  const count = await withTransaction(async (db) => {
    const { rows } = await db.query(
      "INSERT INTO stock_counts (name, category, location, blind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
      [name, category, location, b.blind !== false, text(b.note) || null, req.user.username]
    );
    const c = rows[0];
    const ids = Array.isArray(b.item_ids) ? b.item_ids.map(Number).filter(Boolean) : null;
    const { rowCount } = await db.query(
      `INSERT INTO stock_count_lines (count_id, item_id, item_name, cat, unit, expected, unit_cost)
       SELECT $1, id, name, cat, unit, qty, avg_cost FROM items
       WHERE active AND ($2::text IS NULL OR cat = $2) AND ($3::text IS NULL OR location = $3)
         AND ($4::int[] IS NULL OR id = ANY($4))`,
      [c.id, category, location, ids]
    );
    if (!rowCount) throw new HttpError(400, "No items match that selection");
    await audit(db, req.user, "count.create", "stock_count", c.id, { name, items: rowCount });
    return c;
  });
  res.status(201).json(count);
});

async function loadCount(db, req, id) {
  const { rows } = await db.query("SELECT * FROM stock_counts WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Stock count not found");
  const count = rows[0];
  const { rows: lines } = await db.query("SELECT * FROM stock_count_lines WHERE count_id = $1 ORDER BY cat, item_name", [id]);
  const approver = can(req.user.role, "counts.approve");
  // Blind counts hide the expected quantity from counters until the count is submitted.
  const hideExpected = count.blind && count.status === "open" && !approver;
  const showCost = can(req.user.role, "costs.view");
  count.lines = lines.map((l) => {
    const variance = l.counted == null ? null : round2(l.counted - l.expected);
    const out = { ...l, variance, variance_value: variance == null ? null : round2(variance * l.unit_cost) };
    if (hideExpected) {
      delete out.expected;
      delete out.variance;
      delete out.variance_value;
    }
    if (!showCost) {
      delete out.unit_cost;
      delete out.variance_value;
    }
    return out;
  });
  count.hide_expected = hideExpected;
  return count;
}

router.get("/counts/:id", requirePerm("counts.enter"), async (req, res) => {
  const count = await loadCount(pool, req, idParam(req.params.id));
  const settings = await getSettings();
  count.variance_value_limit = Number(settings.count_variance_value_limit) || 0;
  res.json(count);
});

/** Write counted quantities and reasons for many lines in one statement (one trip to the database). */
async function saveCountLines(db, id, lines, username) {
  if (!Array.isArray(lines) || !lines.length) return;
  const ids = [], counted = [], reasons = [];
  for (const l of lines) {
    ids.push(Number(l.id));
    counted.push(l.counted === "" || l.counted == null ? null : parseNumber(l.counted, "counted"));
    reasons.push(text(l.reason) || null);
  }
  await db.query(
    `UPDATE stock_count_lines l SET counted = v.counted, reason = v.reason, counted_by = $4
     FROM unnest($1::int[], $2::numeric[], $3::text[]) AS v(id, counted, reason)
     WHERE l.id = v.id AND l.count_id = $5`,
    [ids, counted, reasons, username, id]
  );
}

/** Lock a count and check the user may still change its lines. */
async function lockEditableCount(db, req, id) {
  const { rows } = await db.query("SELECT * FROM stock_counts WHERE id = $1 FOR UPDATE", [id]);
  if (!rows.length) throw new HttpError(404, "Stock count not found");
  if (rows[0].status !== "open" && !(rows[0].status === "submitted" && can(req.user.role, "counts.approve"))) {
    throw new HttpError(400, "This count can no longer be changed");
  }
  return rows[0];
}

// Save counted quantities: { lines: [{ id, counted, reason }] }
router.put("/counts/:id", requirePerm("counts.enter"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    await lockEditableCount(db, req, id);
    await saveCountLines(db, id, req.body?.lines, req.user.username);
  });
  res.json({ ok: true });
});

// Submit. The sheet's latest numbers can come with it ({ lines }), so it is one click and one request.
router.post("/counts/:id/submit", requirePerm("counts.enter"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const c = await lockEditableCount(db, req, id);
    if (c.status !== "open") throw new HttpError(400, "This count was already submitted");
    await saveCountLines(db, id, req.body?.lines, req.user.username);
    const { rows: missing } = await db.query("SELECT count(*)::int AS n FROM stock_count_lines WHERE count_id = $1 AND counted IS NULL", [id]);
    if (missing[0].n) throw new HttpError(400, `${missing[0].n} item(s) have not been counted yet`);
    await db.query("UPDATE stock_counts SET status = 'submitted', submitted_by = $1, submitted_at = now() WHERE id = $2", [req.user.username, id]);
    await audit(db, req.user, "count.submit", "stock_count", id);
  });
  res.json({ ok: true });
});

// Approving posts one adjustment per line with a variance. Movements recorded since the
// count started are kept: the variance is applied to today's quantity.
router.post("/counts/:id/approve", requirePerm("counts.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const result = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM stock_counts WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Stock count not found");
    const c = rows[0];
    if (c.status !== "open" && c.status !== "submitted") throw new HttpError(400, "This count is already closed");
    await saveCountLines(db, id, req.body?.lines, req.user.username);
    if (c.status === "open") {
      const { rows: missing } = await db.query("SELECT count(*)::int AS n FROM stock_count_lines WHERE count_id = $1 AND counted IS NULL", [id]);
      if (missing[0].n) throw new HttpError(400, `${missing[0].n} item(s) have not been counted yet`);
    }
    // Lock every item with a difference, then post all of them in one statement (same result as
    // one moveStock per line: quantity changes, average cost stays, one stock history row each).
    const { rows: lines } = await db.query(
      `SELECT l.item_id, l.counted, l.expected, l.reason, i.qty, i.avg_cost, i.name
       FROM stock_count_lines l JOIN items i ON i.id = l.item_id
       WHERE l.count_id = $1 AND l.counted <> l.expected
       ORDER BY l.item_id FOR UPDATE OF i`,
      [id]
    );
    const posts = [];
    for (const l of lines) {
      let change = round2(l.counted - l.expected);
      if (l.qty + change < 0) change = -l.qty;
      if (change) posts.push({ ...l, change, after: round2(l.qty + change) });
    }
    let value = 0;
    if (posts.length) {
      await db.query(
        `WITH v AS (SELECT * FROM unnest($1::int[], $2::numeric[]) AS v(item_id, qty_after))
         UPDATE items i SET qty = v.qty_after, updated_at = now() FROM v WHERE i.id = v.item_id`,
        [posts.map((p) => p.item_id), posts.map((p) => p.after)]
      );
      await db.query(
        `INSERT INTO stock_movements (item_id, item_name, change, qty_after, reason, note, username, unit_cost, value, ref_type, ref_id, avg_cost_before)
         SELECT v.item_id, v.name, v.change, v.qty_after, 'count', v.note, $7, v.cost, round(v.change * v.cost, 2), 'stock_count', $8, v.cost
         FROM unnest($1::int[], $2::text[], $3::numeric[], $4::numeric[], $5::text[], $6::numeric[]) AS v(item_id, name, change, qty_after, note, cost)`,
        [posts.map((p) => p.item_id), posts.map((p) => p.name), posts.map((p) => p.change), posts.map((p) => p.after),
          posts.map((p) => `${c.name}${p.reason ? ": " + p.reason : ""}`), posts.map((p) => p.avg_cost), req.user.username, id]
      );
      value = posts.reduce((s, p) => s + p.change * p.avg_cost, 0);
    }
    await db.query("UPDATE stock_counts SET status = 'approved', approved_by = $1, approved_at = now() WHERE id = $2", [req.user.username, id]);
    await audit(db, req.user, "count.approve", "stock_count", id, { adjusted: posts.length, variance_value: round2(value) });
    return { adjusted: posts.length, variance_value: round2(value) };
  });
  res.json(result);
});

router.post("/counts/:id/cancel", requirePerm("counts.enter"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rowCount } = await pool.query("UPDATE stock_counts SET status = 'cancelled' WHERE id = $1 AND status IN ('open', 'submitted')", [id]);
  if (!rowCount) throw new HttpError(400, "This count is already closed");
  await audit(null, req.user, "count.cancel", "stock_count", id);
  res.json({ ok: true });
});

router.get("/meta/stock", (req, res) => {
  res.json({ item_types: ITEM_TYPES, reasons: ALL_REASONS, waste_reasons: WASTE_REASONS });
});

module.exports = router;
