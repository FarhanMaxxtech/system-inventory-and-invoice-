// Supplier directory.
const express = require("express");
const { pool } = require("../db");
const { HttpError, text, textOrNull, parseNumber, can, requirePerm, audit, idParam } = require("../lib/core");

const router = express.Router();
const FIELDS = ["name", "contact_person", "phone", "email", "address", "reg_no", "tax_no", "payment_terms_days", "delivery_days", "min_order", "bank_details", "notes", "active"];

function input(body, partial) {
  const s = {};
  for (const f of FIELDS) {
    if (body[f] === undefined) continue;
    if (f === "payment_terms_days") s[f] = parseNumber(body[f], "payment terms", { decimals: 0 }) ?? 30;
    else if (f === "min_order") s[f] = body[f] === "" || body[f] === null ? null : parseNumber(body[f], "minimum order");
    else if (f === "active") s[f] = body[f] !== false;
    else s[f] = f === "name" ? text(body[f]) : textOrNull(body[f]);
  }
  if ((!partial || s.name !== undefined) && !s.name) throw new HttpError(400, "Supplier name is required");
  return s;
}

const strip = (req, row) => {
  const out = { ...row };
  if (!can(req.user.role, "suppliers.bank")) delete out.bank_details;
  if (!can(req.user.role, "payments.view")) {
    delete out.total_spend;
    delete out.balance;
  }
  return out;
};

router.get("/suppliers", requirePerm("stock.view"), async (req, res) => {
  // Names are for the item and invoice forms; details need suppliers.view.
  const full = can(req.user.role, "suppliers.view");
  const { rows } = await pool.query(
    full
      ? `SELECT s.*,
           (SELECT count(*)::int FROM items i WHERE i.supplier_id = s.id AND i.active) AS item_count,
           (SELECT COALESCE(sum(CASE WHEN v.kind = 'credit_note' THEN -v.total ELSE v.total END), 0) FROM invoices v
              WHERE v.supplier_id = s.id AND v.status = 'posted') AS total_spend,
           (SELECT COALESCE(sum(CASE WHEN v.kind = 'credit_note' THEN -v.total ELSE v.total END - COALESCE(p.paid, 0)), 0)
              FROM invoices v LEFT JOIN (SELECT invoice_id, sum(amount) AS paid FROM payments GROUP BY invoice_id) p ON p.invoice_id = v.id
              WHERE v.supplier_id = s.id AND v.status = 'posted') AS balance
         FROM suppliers s ORDER BY s.active DESC, lower(s.name)`
      : "SELECT id, name, active FROM suppliers ORDER BY lower(name)"
  );
  res.json(rows.map((r) => strip(req, r)));
});

router.get("/suppliers/:id", requirePerm("suppliers.view"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("SELECT * FROM suppliers WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Supplier not found");
  const { rows: prices } = await pool.query(
    `SELECT l.description, i.name AS item_name, l.qty, l.unit, l.unit_price, v.invoice_date, v.invoice_no
     FROM invoice_lines l JOIN invoices v ON v.id = l.invoice_id LEFT JOIN items i ON i.id = l.item_id
     WHERE v.supplier_id = $1 AND v.status = 'posted' ORDER BY v.invoice_date DESC NULLS LAST, l.id DESC LIMIT 50`,
    [id]
  );
  res.json({ ...strip(req, rows[0]), recent_prices: prices });
});

router.post("/suppliers", requirePerm("suppliers.add"), async (req, res) => {
  const s = input(req.body || {}, false);
  if (!can(req.user.role, "suppliers.bank")) delete s.bank_details;
  const keys = Object.keys(s);
  try {
    const { rows } = await pool.query(
      `INSERT INTO suppliers (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
      Object.values(s)
    );
    await audit(null, req.user, "supplier.create", "supplier", rows[0].id, { name: rows[0].name });
    res.status(201).json(strip(req, rows[0]));
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "A supplier with that name already exists");
    throw err;
  }
});

router.put("/suppliers/:id", requirePerm("suppliers.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const s = input(req.body || {}, true);
  if (!can(req.user.role, "suppliers.bank")) delete s.bank_details;
  const keys = Object.keys(s);
  if (!keys.length) throw new HttpError(400, "Nothing to update");
  const { rows: before } = await pool.query("SELECT * FROM suppliers WHERE id = $1", [id]);
  if (!before.length) throw new HttpError(404, "Supplier not found");
  try {
    const { rows } = await pool.query(
      `UPDATE suppliers SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1} RETURNING *`,
      [...Object.values(s), id]
    );
    const changes = {};
    for (const k of keys) {
      if (String(before[0][k] ?? "") !== String(s[k] ?? "")) changes[k] = k === "bank_details" ? "changed" : { from: before[0][k], to: s[k] };
    }
    if (Object.keys(changes).length) await audit(null, req.user, "supplier.update", "supplier", id, { name: rows[0].name, changes });
    res.json(strip(req, rows[0]));
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "A supplier with that name already exists");
    throw err;
  }
});

module.exports = router;
