// Purchasing: reorder suggestions, purchase orders, goods received notes (deliveries) and supplier scores.
const express = require("express");
const { pool, withTransaction } = require("../db");
const {
  HttpError, text, textOrNull, parseNumber, parseDate, round2, round4, can, requirePerm, audit, getSettings, idParam,
} = require("../lib/core");
const { moveStock } = require("../lib/stock");
const { recordCostsLater } = require("../lib/recipes");

const router = express.Router();
const OPEN_PO = ["draft", "submitted", "approved", "sent", "partial"];
const pad = (n) => String(n).padStart(5, "0");

// ---------- reorder suggestions ----------

// Items at or below their low-stock level, or that will run out before the supplier can deliver,
// minus what is already on order. Suggested quantity is in stock units and in purchase units.
async function reorderSuggestions(db = pool) {
  const { rows } = await db.query(
    `WITH use AS (
       SELECT item_id, -sum(change) / 30.0 AS daily FROM stock_movements
       WHERE change < 0 AND reason NOT IN ('correction', 'count') AND created_at >= now() - interval '30 days' GROUP BY item_id),
     onorder AS (
       SELECT l.item_id, sum(GREATEST(l.qty - l.received_qty, 0) * l.units_per) AS qty
       FROM purchase_order_lines l JOIN purchase_orders p ON p.id = l.po_id
       WHERE p.status IN ('draft', 'submitted', 'approved', 'sent', 'partial') AND NOT l.backordered
       GROUP BY l.item_id)
     SELECT i.id AS item_id, i.cat, i.name, i.qty, i.unit, i.min, i.max_qty, i.reorder_qty, i.lead_time_days,
            i.supplier_id, s.name AS supplier, i.purchase_unit, i.units_per_purchase, i.last_cost,
            round(COALESCE(u.daily, 0), 2) AS daily_use,
            CASE WHEN COALESCE(u.daily, 0) > 0 THEN round(i.qty / u.daily, 1) END AS days_left,
            COALESCE(o.qty, 0)::numeric(12,2) AS on_order
     FROM items i LEFT JOIN use u ON u.item_id = i.id LEFT JOIN onorder o ON o.item_id = i.id
       LEFT JOIN suppliers s ON s.id = i.supplier_id
     WHERE i.active AND (i.qty <= i.min OR (u.daily > 0 AND i.qty / u.daily <= COALESCE(i.lead_time_days, 3) + 2))
     ORDER BY i.qty = 0 DESC, days_left NULLS LAST, i.cat, i.name`
  );
  return rows
    .map((r) => {
      const leadDays = r.lead_time_days ?? 3;
      const target = Math.max(r.max_qty ?? 0, r.min * 2, r.min + r.daily_use * (leadDays + 7));
      let need = Math.max(r.reorder_qty ?? 0, target - r.qty) - r.on_order;
      need = Math.max(0, round2(need));
      const per = r.units_per_purchase || 1;
      const purchaseQty = Math.ceil(need / per);
      return { ...r, suggested_qty: need, suggested_purchase_qty: purchaseQty, purchase_unit: r.purchase_unit || r.unit };
    })
    .filter((r) => r.suggested_purchase_qty > 0);
}

router.get("/reorder", requirePerm("purchasing.view"), async (req, res) => {
  res.json(await reorderSuggestions());
});

// Create draft POs from suggestions: { lines: [{ item_id, qty (purchase units) }] } grouped by each item's supplier.
router.post("/reorder/create-pos", requirePerm("purchasing.edit"), async (req, res) => {
  const wanted = Array.isArray(req.body?.lines) ? req.body.lines : null;
  const result = await withTransaction(async (db) => {
    const suggestions = await reorderSuggestions(db);
    const picks = wanted
      ? wanted.map((w) => ({ item_id: Number(w.item_id), qty: parseNumber(w.qty, "quantity", { decimals: 3 }), supplier_id: Number(w.supplier_id) || null }))
      : suggestions.map((s) => ({ item_id: s.item_id, qty: s.suggested_purchase_qty }));
    const bySupplier = new Map();
    const skipped = [];
    for (const p of picks) {
      if (!(p.qty > 0)) continue;
      const { rows } = await db.query("SELECT id, name, unit, purchase_unit, units_per_purchase, last_cost, supplier_id FROM items WHERE id = $1 AND active", [p.item_id]);
      const it = rows[0];
      if (!it) continue;
      const sup = p.supplier_id || it.supplier_id;
      if (!sup) {
        skipped.push(it.name);
        continue;
      }
      if (!bySupplier.has(sup)) bySupplier.set(sup, []);
      bySupplier.get(sup).push({
        item_id: it.id, description: it.name, qty: p.qty, unit: it.purchase_unit || it.unit, units_per: it.units_per_purchase || 1,
        unit_price: round4((it.last_cost || 0) * (it.units_per_purchase || 1)),
      });
    }
    const created = [];
    for (const [supplierId, lines] of bySupplier) {
      created.push(await createPo(db, req.user, { supplier_id: supplierId, notes: "Created from reorder suggestions" }, lines));
    }
    return { created, skipped };
  });
  res.status(201).json(result);
});

// ---------- purchase orders ----------

function poLinesInput(list) {
  if (!Array.isArray(list)) return null;
  return list
    .map((l, i) => {
      const qty = parseNumber(l.qty, "quantity", { decimals: 3 }) ?? 0;
      const unit_price = parseNumber(l.unit_price, "unit price", { decimals: 4 }) ?? 0;
      return {
        line_no: i + 1,
        item_id: Number(l.item_id) || null,
        description: text(l.description).slice(0, 300),
        qty,
        unit: textOrNull(l.unit),
        units_per: parseNumber(l.units_per, "units per", { decimals: 3 }) || 1,
        unit_price,
        line_total: round2(qty * unit_price),
      };
    })
    .filter((l) => l.qty > 0 && (l.item_id || l.description));
}

async function fillLineDefaults(db, lines) {
  for (const l of lines) {
    if (!l.item_id) continue;
    const { rows } = await db.query("SELECT name, unit, purchase_unit, units_per_purchase FROM items WHERE id = $1", [l.item_id]);
    if (!rows.length) throw new HttpError(400, "One of the items no longer exists");
    if (!l.description) l.description = rows[0].name;
    if (!l.unit) l.unit = rows[0].purchase_unit || rows[0].unit;
  }
  return lines;
}

async function writePoLines(db, poId, lines) {
  await db.query("DELETE FROM purchase_order_lines WHERE po_id = $1", [poId]);
  let total = 0;
  for (const l of lines) {
    await db.query(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, description, qty, unit, units_per, unit_price, line_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [poId, l.line_no, l.item_id, l.description, l.qty, l.unit, l.units_per, l.unit_price, l.line_total]
    );
    total += l.line_total;
  }
  await db.query("UPDATE purchase_orders SET total = $1, updated_at = now() WHERE id = $2", [round2(total), poId]);
}

async function createPo(db, user, h, lines) {
  const { rows: sup } = await db.query("SELECT id FROM suppliers WHERE id = $1", [h.supplier_id]);
  if (!sup.length) throw new HttpError(400, "Choose a supplier");
  const { rows } = await db.query(
    `INSERT INTO purchase_orders (po_no, supplier_id, order_date, expected_date, notes, created_by)
     VALUES ('tmp-' || gen_random_uuid(), $1, COALESCE($2, current_date), $3, $4, $5) RETURNING id, order_date`,
    [h.supplier_id, h.order_date || null, h.expected_date || null, h.notes || null, user.username]
  );
  const id = rows[0].id;
  const poNo = `PO-${String(rows[0].order_date).slice(0, 7).replace("-", "")}-${pad(id)}`;
  await db.query("UPDATE purchase_orders SET po_no = $1 WHERE id = $2", [poNo, id]);
  if (!h.expected_date) {
    // Default delivery date: today + the longest lead time of the items (3 days if unknown).
    await db.query(
      `UPDATE purchase_orders SET expected_date = order_date + COALESCE(
         (SELECT max(lead_time_days) FROM items WHERE id = ANY($1::int[])), 3) WHERE id = $2`,
      [lines.map((l) => l.item_id).filter(Boolean), id]
    );
  }
  lines = lines.map((l, i) => ({ ...l, line_no: i + 1, line_total: round2(l.qty * l.unit_price) }));
  await writePoLines(db, id, await fillLineDefaults(db, lines));
  await audit(db, user, "po.create", "purchase_order", id, { po_no: poNo, lines: lines.length });
  return { id, po_no: poNo };
}

async function loadPo(db, id) {
  const { rows } = await db.query(
    `SELECT p.*, s.name AS supplier_name, s.phone AS supplier_phone, s.email AS supplier_email, s.address AS supplier_address,
            s.min_order AS supplier_min_order
     FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = $1`,
    [id]
  );
  if (!rows.length) throw new HttpError(404, "Purchase order not found");
  const po = rows[0];
  const { rows: lines } = await db.query(
    `SELECT l.*, i.name AS item_name, i.unit AS stock_unit, i.qty AS in_stock
     FROM purchase_order_lines l LEFT JOIN items i ON i.id = l.item_id WHERE l.po_id = $1 ORDER BY l.line_no`,
    [id]
  );
  po.lines = lines.map((l) => ({ ...l, outstanding: l.backordered ? 0 : Math.max(0, round4(l.qty - l.received_qty)) }));
  const { rows: grns } = await db.query(
    "SELECT id, grn_no, status, received_date, delivery_ref, received_by FROM goods_receipts WHERE po_id = $1 ORDER BY id",
    [id]
  );
  po.receipts = grns;
  const { rows: invs } = await db.query(
    "SELECT id, invoice_no, status, invoice_date, total FROM invoices WHERE po_id = $1 AND status NOT IN ('void', 'rejected') ORDER BY id",
    [id]
  );
  po.invoices = invs;
  po.received_pct = po.lines.length ? Math.round((po.lines.reduce((s, l) => s + Math.min(l.received_qty, l.qty), 0) / po.lines.reduce((s, l) => s + l.qty, 0)) * 100) : 0;
  po.overdue = OPEN_PO.includes(po.status) && po.expected_date && po.expected_date < new Date().toISOString().slice(0, 10);
  return po;
}

router.get("/purchase-orders", requirePerm("purchasing.view"), async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.status === "open") where.push(`p.status IN ('draft','submitted','approved','sent','partial')`);
  else if (req.query.status) {
    params.push(String(req.query.status));
    where.push(`p.status = $${params.length}`);
  }
  if (req.query.supplier_id) {
    params.push(Number(req.query.supplier_id));
    where.push(`p.supplier_id = $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT p.id, p.po_no, p.status, p.order_date, p.expected_date, p.total, p.created_by, p.approved_by, s.name AS supplier_name,
            (SELECT count(*)::int FROM purchase_order_lines l WHERE l.po_id = p.id) AS lines,
            (SELECT round(100 * sum(LEAST(received_qty, qty)) / NULLIF(sum(qty), 0)) FROM purchase_order_lines l WHERE l.po_id = p.id) AS received_pct
     FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.id DESC LIMIT 300`,
    params
  );
  const todayStr = new Date().toISOString().slice(0, 10);
  res.json(rows.map((r) => ({ ...r, overdue: OPEN_PO.includes(r.status) && r.expected_date && r.expected_date < todayStr })));
});

router.get("/purchase-orders/:id", requirePerm("purchasing.view"), async (req, res) => {
  res.json(await loadPo(pool, idParam(req.params.id)));
});

router.post("/purchase-orders", requirePerm("purchasing.edit"), async (req, res) => {
  const b = req.body || {};
  const lines = poLinesInput(b.lines) || [];
  const created = await withTransaction((db) =>
    createPo(db, req.user, {
      supplier_id: Number(b.supplier_id), order_date: parseDate(b.order_date, "order date"), expected_date: parseDate(b.expected_date, "delivery date"), notes: textOrNull(b.notes),
    }, lines)
  );
  res.status(201).json(await loadPo(pool, created.id));
});

router.put("/purchase-orders/:id", requirePerm("purchasing.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const po = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT status FROM purchase_orders WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Purchase order not found");
    const editable = ["draft", "submitted"].includes(rows[0].status);
    if (!editable && (b.lines || b.supplier_id)) throw new HttpError(400, "This order is approved; only the delivery date and notes can change");
    const sets = [];
    const vals = [];
    const add = (col, v) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.supplier_id !== undefined && editable) add("supplier_id", Number(b.supplier_id));
    if (b.expected_date !== undefined) add("expected_date", parseDate(b.expected_date, "delivery date"));
    if (b.order_date !== undefined && editable) add("order_date", parseDate(b.order_date, "order date") || new Date().toISOString().slice(0, 10));
    if (b.notes !== undefined) add("notes", textOrNull(b.notes));
    if (sets.length) {
      vals.push(id);
      await db.query(`UPDATE purchase_orders SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
    }
    const lines = poLinesInput(b.lines);
    if (lines) await writePoLines(db, id, await fillLineDefaults(db, lines));
    // Editing a submitted order sends it back to draft so it is approved again.
    if (rows[0].status === "submitted" && lines) await db.query("UPDATE purchase_orders SET status = 'draft' WHERE id = $1", [id]);
    await audit(db, req.user, "po.update", "purchase_order", id, { lines: lines?.length });
    return loadPo(db, id);
  });
  res.json(po);
});

// Submit: orders within the approval limit, or submitted by an approver, are approved straight away.
router.post("/purchase-orders/:id/submit", requirePerm("purchasing.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const po = await withTransaction(async (db) => {
    const cur = await loadPo(db, id);
    if (cur.status !== "draft") throw new HttpError(400, "Only draft orders can be submitted");
    if (!cur.lines.length) throw new HttpError(400, "Add at least one line");
    const limit = Number((await getSettings(db)).po_approval_limit) || 0;
    const auto = can(req.user.role, "purchasing.approve") || cur.total <= limit;
    await db.query(
      `UPDATE purchase_orders SET status = $1, submitted_by = $2, submitted_at = now(),
         approved_by = CASE WHEN $3 THEN $2 END, approved_at = CASE WHEN $3 THEN now() END, updated_at = now() WHERE id = $4`,
      [auto ? "approved" : "submitted", req.user.username, auto, id]
    );
    await audit(db, req.user, auto ? "po.approve" : "po.submit", "purchase_order", id, { total: cur.total, auto_approved: auto && !can(req.user.role, "purchasing.approve") });
    return loadPo(db, id);
  });
  res.json(po);
});

router.post("/purchase-orders/:id/approve", requirePerm("purchasing.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rowCount } = await pool.query(
    "UPDATE purchase_orders SET status = 'approved', approved_by = $1, approved_at = now(), updated_at = now() WHERE id = $2 AND status = 'submitted'",
    [req.user.username, id]
  );
  if (!rowCount) throw new HttpError(400, "Only submitted orders can be approved");
  await audit(null, req.user, "po.approve", "purchase_order", id);
  res.json(await loadPo(pool, id));
});

router.post("/purchase-orders/:id/sent", requirePerm("purchasing.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rowCount } = await pool.query(
    "UPDATE purchase_orders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1 AND status = 'approved'",
    [id]
  );
  if (!rowCount) throw new HttpError(400, "Approve the order before marking it sent");
  await audit(null, req.user, "po.sent", "purchase_order", id);
  res.json(await loadPo(pool, id));
});

// Cancel an order with nothing received; or close one that is part-received (the rest is not coming).
router.post("/purchase-orders/:id/cancel", requirePerm("purchasing.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  const po = await withTransaction(async (db) => {
    const cur = await loadPo(db, id);
    if (!OPEN_PO.includes(cur.status)) throw new HttpError(400, "This order is already closed");
    const anyReceived = cur.lines.some((l) => l.received_qty > 0);
    if (anyReceived) {
      await db.query("UPDATE purchase_order_lines SET backordered = true WHERE po_id = $1 AND received_qty < qty", [id]);
      await db.query("UPDATE purchase_orders SET status = 'completed', closed_at = now(), cancel_reason = $1, updated_at = now() WHERE id = $2", [reason, id]);
    } else {
      await db.query("UPDATE purchase_orders SET status = 'cancelled', closed_at = now(), cancel_reason = $1, updated_at = now() WHERE id = $2", [reason, id]);
    }
    await audit(db, req.user, anyReceived ? "po.close" : "po.cancel", "purchase_order", id, { reason });
    return loadPo(db, id);
  });
  res.json(po);
});

// ---------- goods received (deliveries) ----------

async function loadGrn(db, id) {
  const { rows } = await db.query(
    `SELECT g.*, s.name AS supplier_name, p.po_no FROM goods_receipts g
     LEFT JOIN suppliers s ON s.id = g.supplier_id LEFT JOIN purchase_orders p ON p.id = g.po_id WHERE g.id = $1`,
    [id]
  );
  if (!rows.length) throw new HttpError(404, "Delivery not found");
  const g = rows[0];
  const { rows: lines } = await db.query(
    `SELECT gl.*, i.name AS item_name, i.unit AS stock_unit, pl.qty AS ordered_qty, pl.unit AS ordered_unit
     FROM goods_receipt_lines gl LEFT JOIN items i ON i.id = gl.item_id LEFT JOIN purchase_order_lines pl ON pl.id = gl.po_line_id
     WHERE gl.grn_id = $1 ORDER BY gl.id`,
    [id]
  );
  g.lines = lines;
  g.total = round2(lines.reduce((s, l) => s + l.received_qty * l.unit_price, 0));
  const { rows: docs } = await db.query("SELECT id, filename, mime FROM documents WHERE grn_id = $1 ORDER BY id", [id]);
  g.documents = docs;
  return g;
}

async function postGrn(db, user, id) {
  const g = await loadGrn(db, id);
  for (const l of g.lines) {
    if (l.item_id && l.received_qty > 0) {
      const stockQty = round4(l.received_qty * (l.units_per || 1));
      await moveStock(db, l.item_id, stockQty, {
        reason: "receive", unitCost: round4(l.unit_price / (l.units_per || 1)), username: user.username,
        note: `${g.grn_no}${g.po_no ? " / " + g.po_no : ""} ${g.supplier_name || ""}`.trim(), refType: "grn", refId: id, batch: l.batch, exp: l.exp,
      });
    }
    if (l.po_line_id) {
      await db.query("UPDATE purchase_order_lines SET received_qty = received_qty + $1 WHERE id = $2", [l.received_qty, l.po_line_id]);
    }
  }
  await db.query("UPDATE goods_receipts SET status = 'posted', approved_by = COALESCE(approved_by, $1), approved_at = COALESCE(approved_at, now()) WHERE id = $2", [user.username, id]);
  if (g.po_id) {
    const { rows } = await db.query(
      "SELECT bool_and(received_qty >= qty OR backordered) AS done FROM purchase_order_lines WHERE po_id = $1",
      [g.po_id]
    );
    await db.query(
      `UPDATE purchase_orders SET status = CASE WHEN $1 THEN 'completed' ELSE 'partial' END,
         closed_at = CASE WHEN $1 THEN now() END, updated_at = now() WHERE id = $2 AND status <> 'cancelled'`,
      [!!rows[0].done, g.po_id]
    );
  }
  await audit(db, user, "grn.post", "goods_receipt", id, { grn_no: g.grn_no, po: g.po_no, value: g.total });
}

router.get("/goods-receipts", requirePerm("purchasing.view"), async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.status) {
    params.push(String(req.query.status));
    where.push(`g.status = $${params.length}`);
  }
  if (req.query.po_id) {
    params.push(Number(req.query.po_id));
    where.push(`g.po_id = $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT g.id, g.grn_no, g.status, g.received_date, g.delivery_ref, g.received_by, g.needs_approval_reasons, s.name AS supplier_name, p.po_no,
            (SELECT round(sum(received_qty * unit_price), 2) FROM goods_receipt_lines l WHERE l.grn_id = g.id) AS total,
            (SELECT sum(rejected_qty) FROM goods_receipt_lines l WHERE l.grn_id = g.id) AS rejected
     FROM goods_receipts g LEFT JOIN suppliers s ON s.id = g.supplier_id LEFT JOIN purchase_orders p ON p.id = g.po_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY g.id DESC LIMIT 300`,
    params
  );
  res.json(rows);
});

router.get("/goods-receipts/:id", requirePerm("purchasing.view"), async (req, res) => {
  res.json(await loadGrn(pool, idParam(req.params.id)));
});

// Record a delivery. Lines: { po_line_id?, item_id, description, received_qty, rejected_qty, reject_reason, unit_price, batch, exp, substitute_note }
// Unusual deliveries (no PO, more than ordered, price change, substitutions) wait for a manager; others post at once.
router.post("/goods-receipts", requirePerm("receiving.edit"), async (req, res) => {
  const b = req.body || {};
  const poId = Number(b.po_id) || null;
  const result = await withTransaction(async (db) => {
    let po = null;
    let supplierId = Number(b.supplier_id) || null;
    if (poId) {
      await db.query("SELECT id FROM purchase_orders WHERE id = $1 FOR UPDATE", [poId]);
      po = await loadPo(db, poId);
      if (!["approved", "sent", "partial"].includes(po.status)) throw new HttpError(400, "This order is not approved or is already closed");
      supplierId = po.supplier_id;
    }
    if (!supplierId) throw new HttpError(400, "Choose the supplier");
    const settings = await getSettings(db);
    const pct = Number(settings.grn_price_variance_pct) || 10;
    const reasons = [];
    if (!po) reasons.push("Delivery without a purchase order");
    const lines = [];
    for (const raw of Array.isArray(b.lines) ? b.lines : []) {
      const received = parseNumber(raw.received_qty, "received quantity", { decimals: 3 }) ?? 0;
      const rejected = parseNumber(raw.rejected_qty, "rejected quantity", { decimals: 3 }) ?? 0;
      if (!received && !rejected) continue;
      if (rejected > 0 && !text(raw.reject_reason)) throw new HttpError(400, "Give a reason for rejected or damaged goods");
      const poLine = raw.po_line_id ? po?.lines.find((l) => l.id === Number(raw.po_line_id)) : null;
      if (raw.po_line_id && !poLine) throw new HttpError(400, "A line does not belong to this order");
      const itemId = Number(raw.item_id) || poLine?.item_id || null;
      let unitsPer = poLine?.units_per;
      if (!unitsPer && itemId) {
        const { rows } = await db.query("SELECT units_per_purchase FROM items WHERE id = $1", [itemId]);
        unitsPer = rows[0]?.units_per_purchase || 1;
      }
      const price = parseNumber(raw.unit_price, "unit price", { decimals: 4 }) ?? poLine?.unit_price ?? 0;
      const line = {
        po_line_id: poLine?.id || null, item_id: itemId,
        description: text(raw.description) || poLine?.description || "Item",
        received_qty: received, rejected_qty: rejected, reject_reason: textOrNull(raw.reject_reason),
        units_per: unitsPer || 1, unit_price: price, ordered_price: poLine?.unit_price ?? null,
        batch: textOrNull(raw.batch), exp: parseDate(raw.exp, "expiry") || null, substitute_note: textOrNull(raw.substitute_note),
      };
      if (poLine && received > poLine.outstanding + 0.0001) reasons.push(`More ${line.description} than ordered (${received} vs ${poLine.outstanding} outstanding)`);
      if (poLine && poLine.unit_price > 0 && Math.abs((price - poLine.unit_price) / poLine.unit_price) * 100 >= pct) {
        reasons.push(`${line.description}: price ${price} vs ${poLine.unit_price} on the order`);
      }
      if (line.substitute_note) reasons.push(`${line.description}: substituted (${line.substitute_note})`);
      lines.push(line);
    }
    if (!lines.length) throw new HttpError(400, "Enter what arrived");
    const { rows } = await db.query(
      `INSERT INTO goods_receipts (grn_no, po_id, supplier_id, received_date, delivery_ref, notes, received_by, needs_approval_reasons)
       VALUES ('tmp-' || gen_random_uuid(), $1, $2, COALESCE($3, current_date), $4, $5, $6, $7) RETURNING id`,
      [poId, supplierId, parseDate(b.received_date, "received date") || null, textOrNull(b.delivery_ref), textOrNull(b.notes), req.user.username, reasons.length ? JSON.stringify(reasons) : null]
    );
    const id = rows[0].id;
    await db.query("UPDATE goods_receipts SET grn_no = $1 WHERE id = $2", [`GRN-${pad(id)}`, id]);
    for (const l of lines) {
      await db.query(
        `INSERT INTO goods_receipt_lines (grn_id, po_line_id, item_id, description, received_qty, rejected_qty, reject_reason, units_per, unit_price, ordered_price, batch, exp, substitute_note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, l.po_line_id, l.item_id, l.description, l.received_qty, l.rejected_qty, l.reject_reason, l.units_per, l.unit_price, l.ordered_price, l.batch, l.exp, l.substitute_note]
      );
    }
    const docIds = Array.isArray(b.document_ids) ? b.document_ids.map(Number).filter(Boolean) : [];
    if (docIds.length) await db.query("UPDATE documents SET grn_id = $1 WHERE id = ANY($2::int[]) AND grn_id IS NULL AND invoice_id IS NULL", [id, docIds]);
    await audit(db, req.user, "grn.create", "goods_receipt", id, { po: po?.po_no, needs_approval: reasons });
    if (!reasons.length || can(req.user.role, "receiving.approve")) await postGrn(db, req.user, id);
    return loadGrn(db, id);
  });
  if (result.status === "posted") recordCostsLater(`Delivery ${result.grn_no} received`, req.user.username);
  res.status(201).json(result);
});

router.post("/goods-receipts/:id/approve", requirePerm("receiving.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const g = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT status FROM goods_receipts WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Delivery not found");
    if (rows[0].status !== "pending_approval") throw new HttpError(400, "This delivery is already decided");
    await db.query("UPDATE goods_receipts SET approved_by = $1, approved_at = now() WHERE id = $2", [req.user.username, id]);
    await postGrn(db, req.user, id);
    return loadGrn(db, id);
  });
  recordCostsLater(`Delivery ${g.grn_no} received`, req.user.username);
  res.json(g);
});

router.post("/goods-receipts/:id/reject", requirePerm("receiving.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  const { rowCount } = await pool.query(
    "UPDATE goods_receipts SET status = 'rejected', reject_reason = $1, approved_by = $2, approved_at = now() WHERE id = $3 AND status = 'pending_approval'",
    [reason, req.user.username, id]
  );
  if (!rowCount) throw new HttpError(400, "This delivery is already decided");
  await audit(null, req.user, "grn.reject", "goods_receipt", id, { reason });
  res.json(await loadGrn(pool, id));
});

// ---------- supplier scorecard ----------

async function supplierScores(db = pool, supplierId = null) {
  const { rows } = await db.query(
    `WITH po AS (
       SELECT p.id, p.supplier_id, p.expected_date,
              (SELECT min(g.received_date) FROM goods_receipts g WHERE g.po_id = p.id AND g.status = 'posted') AS first_delivery,
              (SELECT sum(LEAST(l.received_qty, l.qty)) / NULLIF(sum(l.qty), 0) FROM purchase_order_lines l WHERE l.po_id = p.id) AS fill
       FROM purchase_orders p WHERE p.status IN ('partial', 'completed')),
     gl AS (
       SELECT g.supplier_id, sum(l.received_qty) AS rec, sum(l.rejected_qty) AS rej,
              avg(CASE WHEN l.ordered_price > 0 THEN (l.unit_price - l.ordered_price) / l.ordered_price END) AS price_var
       FROM goods_receipts g JOIN goods_receipt_lines l ON l.grn_id = g.id WHERE g.status = 'posted' GROUP BY g.supplier_id)
     SELECT s.id AS supplier_id, s.name AS supplier,
            count(po.id)::int AS orders,
            round(100.0 * avg(CASE WHEN po.first_delivery <= po.expected_date THEN 1 ELSE 0 END) FILTER (WHERE po.expected_date IS NOT NULL), 0) AS on_time_pct,
            round(100.0 * avg(po.fill), 0) AS complete_pct,
            round(100.0 * gl.rej / NULLIF(gl.rec + gl.rej, 0), 1) AS rejected_pct,
            round(100.0 * gl.price_var, 1) AS price_change_pct
     FROM suppliers s LEFT JOIN po ON po.supplier_id = s.id LEFT JOIN gl ON gl.supplier_id = s.id
     WHERE ($1::int IS NULL OR s.id = $1)
     GROUP BY s.id, s.name, gl.rej, gl.rec, gl.price_var ORDER BY s.name`,
    [supplierId]
  );
  return rows.map((r) => {
    if (!r.orders) return { ...r, score: null };
    // 30% on time, 30% complete, 20% quality (no rejections), 20% price kept to the order.
    const onTime = r.on_time_pct ?? 100;
    const complete = r.complete_pct ?? 100;
    const quality = 100 - Math.min(100, (r.rejected_pct ?? 0) * 5);
    const price = 100 - Math.min(100, Math.abs(r.price_change_pct ?? 0) * 5);
    return { ...r, score: Math.round(onTime * 0.3 + complete * 0.3 + quality * 0.2 + price * 0.2) };
  });
}

router.get("/suppliers/:id/scorecard", requirePerm("suppliers.view"), async (req, res) => {
  const [score] = await supplierScores(pool, idParam(req.params.id));
  res.json(score || null);
});

module.exports = { router, supplierScores, reorderSuggestions };
