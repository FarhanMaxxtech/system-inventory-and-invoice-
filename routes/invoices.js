// Invoices, receipts, bills and credit notes: upload, OCR review, approval, posting and payments.
const crypto = require("crypto");
const express = require("express");
const { pool, withTransaction } = require("../db");
const {
  HttpError, text, textOrNull, parseNumber, parseDate, round2, round4, can, requirePerm, audit, getSettings, idParam,
} = require("../lib/core");
const { moveStock } = require("../lib/stock");
const { recordCostsLater } = require("../lib/recipes");

const router = express.Router();
const KINDS = ["invoice", "receipt", "credit_note", "bill"];
const METHODS = ["cash", "bank_transfer", "card", "cheque", "ewallet", "other"];
const MAX_FILE = 10 * 1024 * 1024;
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/gif"];

// ---------- documents ----------

router.post(
  "/documents",
  requirePerm("invoices.edit"),
  express.raw({ type: () => true, limit: MAX_FILE }),
  async (req, res) => {
    const mime = (req.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!FILE_TYPES.includes(mime)) throw new HttpError(400, "Please upload a PDF or a photo (JPG, PNG, WEBP or HEIC)");
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) throw new HttpError(400, "The file is empty");
    let filename = "upload";
    try {
      filename = decodeURIComponent(req.get("x-filename") || "upload").slice(0, 200);
    } catch {}
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    const { rows: same } = await pool.query(
      `SELECT d.invoice_id FROM documents d JOIN invoices v ON v.id = d.invoice_id
       WHERE d.sha256 = $1 AND v.status NOT IN ('void', 'rejected') LIMIT 5`,
      [sha256]
    );
    const { rows } = await pool.query(
      "INSERT INTO documents (filename, mime, size, sha256, data, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, filename, mime, size, sha256, created_at",
      [filename, mime, data.length, sha256, data, req.user.username]
    );
    res.status(201).json({ ...rows[0], same_file_invoices: same.map((r) => r.invoice_id) });
  }
);

router.get("/documents/:id", requirePerm("invoices.view"), async (req, res) => {
  const { rows } = await pool.query("SELECT filename, mime, data FROM documents WHERE id = $1 AND employee_id IS NULL", [idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "File not found");
  if (!can(req.user.role, "payments.view") && (await pool.query("SELECT 1 FROM payments WHERE document_id = $1", [idParam(req.params.id)])).rows.length) {
    throw new HttpError(403, "You don't have access to payment slips");
  }
  res.set("Content-Type", rows[0].mime);
  res.set("Content-Disposition", `inline; filename="${encodeURIComponent(rows[0].filename)}"`);
  res.set("Cache-Control", "private, max-age=3600");
  res.send(rows[0].data);
});

// ---------- helpers ----------

function headerInput(b) {
  const h = {
    kind: b.kind === undefined ? undefined : KINDS.includes(b.kind) ? b.kind : "invoice",
    supplier_id: b.supplier_id === undefined ? undefined : Number(b.supplier_id) || null,
    supplier_name: b.supplier_name === undefined ? undefined : textOrNull(b.supplier_name),
    invoice_no: b.invoice_no === undefined ? undefined : textOrNull(b.invoice_no),
    po_ref: b.po_ref === undefined ? undefined : textOrNull(b.po_ref),
    po_id: b.po_id === undefined ? undefined : Number(b.po_id) || null,
    invoice_date: parseDate(b.invoice_date, "invoice date"),
    due_date: parseDate(b.due_date, "due date"),
    accounting_date: parseDate(b.accounting_date, "accounting date"),
    category: b.category === undefined ? undefined : textOrNull(b.category),
    subtotal: parseNumber(b.subtotal, "subtotal"),
    discount: parseNumber(b.discount, "discount"),
    tax: parseNumber(b.tax, "tax"),
    total: parseNumber(b.total, "total"),
    receive_stock: b.receive_stock === undefined ? undefined : !!b.receive_stock,
    paid_method: b.paid_method === undefined ? undefined : METHODS.includes(b.paid_method) ? b.paid_method : null,
    notes: b.notes === undefined ? undefined : textOrNull(b.notes),
    ocr_text: b.ocr_text === undefined ? undefined : textOrNull(b.ocr_text)?.slice(0, 50000) ?? null,
    ocr_confidence: b.ocr_confidence === undefined || b.ocr_confidence === null ? undefined : parseNumber(b.ocr_confidence, "ocr confidence", { decimals: 1 }),
    ocr_fields: b.ocr_fields === undefined ? undefined : b.ocr_fields && typeof b.ocr_fields === "object" ? JSON.stringify(b.ocr_fields) : null,
    duplicate_ok: b.duplicate_ok === undefined ? undefined : !!b.duplicate_ok,
  };
  for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
  return h;
}

function linesInput(list) {
  if (!Array.isArray(list)) return null;
  return list
    .map((l, i) => {
      const qty = parseNumber(l.qty, "line quantity", { decimals: 3 }) ?? 1;
      const unit_price = parseNumber(l.unit_price, "unit price", { decimals: 4 }) ?? 0;
      const line_total = parseNumber(l.line_total, "line total") ?? round2(qty * unit_price);
      return {
        line_no: i + 1,
        description: text(l.description).slice(0, 300),
        item_id: Number(l.item_id) || null,
        qty,
        unit: textOrNull(l.unit),
        unit_price,
        line_total,
        stock_qty: l.stock_qty === "" || l.stock_qty == null ? null : parseNumber(l.stock_qty, "stock quantity", { decimals: 3 }),
        expense_category: textOrNull(l.expense_category),
        batch: textOrNull(l.batch),
        exp: parseDate(l.exp, "line expiry") || null,
      };
    })
    .filter((l) => l.description || l.item_id || l.line_total);
}

async function writeLines(db, invoiceId, lines) {
  await db.query("DELETE FROM invoice_lines WHERE invoice_id = $1", [invoiceId]);
  for (const l of lines) {
    await db.query(
      `INSERT INTO invoice_lines (invoice_id, line_no, description, item_id, qty, unit, unit_price, line_total, stock_qty, expense_category, batch, exp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [invoiceId, l.line_no, l.description, l.item_id, l.qty, l.unit, l.unit_price, l.line_total, l.stock_qty, l.expense_category, l.batch, l.exp]
    );
  }
}

async function fillDefaults(db, h, existing = {}) {
  // Link the purchase order from its number when one was typed or read from the scan.
  const poRef = h.po_ref !== undefined ? h.po_ref : existing.po_ref;
  if (h.po_id === undefined && !existing.po_id && poRef) {
    const { rows } = await db.query("SELECT id FROM purchase_orders WHERE lower(po_no) = lower($1)", [poRef.trim()]);
    if (rows.length) h.po_id = rows[0].id;
  }
  const poId = h.po_id !== undefined ? h.po_id : existing.po_id;
  if (poId) {
    const { rows } = await db.query("SELECT supplier_id, po_no FROM purchase_orders WHERE id = $1", [poId]);
    if (!rows.length) throw new HttpError(400, "That purchase order does not exist");
    if (!(h.supplier_id !== undefined ? h.supplier_id : existing.supplier_id)) h.supplier_id = rows[0].supplier_id;
    if (!poRef) h.po_ref = rows[0].po_no;
  }
  const supplierId = h.supplier_id !== undefined ? h.supplier_id : existing.supplier_id;
  if (supplierId) {
    const { rows } = await db.query("SELECT name, payment_terms_days FROM suppliers WHERE id = $1", [supplierId]);
    if (!rows.length) throw new HttpError(400, "That supplier does not exist");
    h.supplier_name = rows[0].name;
    const date = h.invoice_date !== undefined ? h.invoice_date : existing.invoice_date;
    const due = h.due_date !== undefined ? h.due_date : existing.due_date;
    if (date && !due) {
      const d = new Date(`${date}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + rows[0].payment_terms_days);
      h.due_date = d.toISOString().slice(0, 10);
    }
  }
  return h;
}

async function findDuplicates(db, inv) {
  const { rows } = await db.query(
    `SELECT v.id, v.invoice_no, v.invoice_date, v.total, v.status, v.supplier_name,
       CASE WHEN $3::text IS NOT NULL AND lower(trim(v.invoice_no)) = lower(trim($3)) THEN 'Same supplier and invoice number'
            WHEN EXISTS (SELECT 1 FROM documents a JOIN documents b ON a.sha256 = b.sha256
                         WHERE a.invoice_id = v.id AND b.invoice_id = $1) THEN 'Same file uploaded before'
            ELSE 'Same supplier, date and amount' END AS why
     FROM invoices v
     WHERE v.id <> $1 AND v.status NOT IN ('void', 'rejected')
       AND (
         ((v.supplier_id = $2 OR lower(v.supplier_name) = lower($4)) AND (
            ($3::text IS NOT NULL AND lower(trim(v.invoice_no)) = lower(trim($3)))
            OR (v.invoice_date = $5 AND v.total = $6 AND $6 > 0)))
         OR EXISTS (SELECT 1 FROM documents a JOIN documents b ON a.sha256 = b.sha256 WHERE a.invoice_id = v.id AND b.invoice_id = $1)
       )
     ORDER BY v.id LIMIT 10`,
    [inv.id, inv.supplier_id, inv.invoice_no || null, inv.supplier_name || "", inv.invoice_date, inv.total]
  );
  return rows;
}

const PAID_SQL = "(SELECT COALESCE(sum(amount), 0) FROM payments p WHERE p.invoice_id = v.id)";

function decorate(row) {
  const sign = row.kind === "credit_note" ? -1 : 1;
  const balance = round2(row.total - row.paid);
  let payment_status = "unpaid";
  if (row.status !== "posted") payment_status = null;
  else if (balance <= 0) payment_status = "paid";
  else if (row.paid > 0) payment_status = "partial";
  const today = new Date().toISOString().slice(0, 10);
  const overdue = payment_status && payment_status !== "paid" && row.due_date && row.due_date < today && sign > 0;
  return { ...row, balance, payment_status, overdue: !!overdue };
}

// What has been paid and what is still owed is only for people who may see payments.
function hidePayments(req, inv) {
  if (can(req.user.role, "payments.view")) return inv;
  const { paid, balance, payment_status, overdue, payments, ...rest } = inv;
  if (payments) rest.documents = rest.documents.filter((d) => !payments.some((p) => p.document_id === d.id));
  return rest;
}

async function loadInvoice(db, req, id) {
  const { rows } = await db.query(`SELECT v.*, ${PAID_SQL} AS paid FROM invoices v WHERE v.id = $1`, [id]);
  if (!rows.length) throw new HttpError(404, "Invoice not found");
  const inv = decorate(rows[0]);
  const { rows: lines } = await db.query(
    `SELECT l.*, i.name AS item_name, i.unit AS item_unit, i.last_cost AS item_last_cost, i.avg_cost AS item_avg_cost, i.units_per_purchase
     FROM invoice_lines l LEFT JOIN items i ON i.id = l.item_id WHERE l.invoice_id = $1 ORDER BY l.line_no`,
    [id]
  );
  const settings = await getSettings(db);
  const pct = Number(settings.invoice_price_variance_pct) || 10;
  inv.lines = lines.map((l) => {
    const stockQty = l.stock_qty ?? (l.item_id ? round4(l.qty * (l.units_per_purchase || 1)) : null);
    const cost = stockQty ? round4(l.line_total / stockQty) : null;
    let price_flag = null;
    if (l.item_id && cost != null && l.item_last_cost > 0) {
      const change = ((cost - l.item_last_cost) / l.item_last_cost) * 100;
      if (Math.abs(change) >= pct) price_flag = { change_pct: Math.round(change * 10) / 10, last_cost: l.item_last_cost, new_cost: cost };
    }
    return { ...l, effective_stock_qty: stockQty, cost_per_stock_unit: cost, price_flag };
  });
  const { rows: docs } = await db.query("SELECT id, filename, mime, size, page_no, created_at FROM documents WHERE invoice_id = $1 ORDER BY page_no, id", [id]);
  inv.documents = docs;
  const { rows: pays } = await db.query("SELECT * FROM payments WHERE invoice_id = $1 ORDER BY paid_on, id", [id]);
  inv.payments = pays;
  inv.duplicates = await findDuplicates(db, inv);
  const linesTotal = round2(inv.lines.reduce((s, l) => s + l.line_total, 0));
  inv.checks = [];
  if (!inv.supplier_id && !inv.supplier_name) inv.checks.push("Supplier is missing");
  if (!inv.invoice_date) inv.checks.push("Invoice date is missing");
  if (!(inv.total > 0)) inv.checks.push("Total is missing");
  if (inv.kind !== "receipt" && !inv.invoice_no) inv.checks.push("Invoice number is missing");
  if (!inv.documents.length) inv.checks.push("No scan or file attached");
  if (inv.lines.length && Math.abs(linesTotal - (inv.subtotal || inv.total)) > 0.05 && Math.abs(linesTotal - inv.total) > 0.05) {
    inv.checks.push(`Lines add up to ${linesTotal.toFixed(2)}, which is not the subtotal or total. A line may be missing or misread`);
  }
  if (Math.abs(round2(inv.subtotal - inv.discount + inv.tax) - inv.total) > 0.05 && inv.subtotal > 0) {
    inv.checks.push("Subtotal − discount + tax does not equal the total");
  }
  if (inv.receive_stock && !inv.lines.some((l) => l.item_id)) inv.checks.push("“Add to stock” is on but no line is linked to a stock item");
  if (inv.lines.some((l) => l.price_flag)) inv.checks.push("Some prices changed a lot since the last purchase");
  if (inv.duplicates.length) inv.checks.push("This may be a duplicate");
  inv.lines_total = linesTotal;
  await addPoMatching(db, inv);
  return inv;
}

// Three-way match: purchase order vs goods received vs this invoice, per stock item (in stock units).
async function addPoMatching(db, inv) {
  inv.matching = null;
  inv.stock_already_received = false;
  if (!inv.po_id) return;
  const { rows: po } = await db.query("SELECT po_no, status FROM purchase_orders WHERE id = $1", [inv.po_id]);
  if (!po.length) return;
  const { rows } = await db.query(
    `WITH ordered AS (
       SELECT item_id, min(description) AS description, sum(qty * units_per) AS qty, sum(line_total) / NULLIF(sum(qty * units_per), 0) AS price
       FROM purchase_order_lines WHERE po_id = $1 AND item_id IS NOT NULL GROUP BY item_id),
     received AS (
       SELECT l.item_id, sum(l.received_qty * l.units_per) AS qty
       FROM goods_receipt_lines l JOIN goods_receipts g ON g.id = l.grn_id
       WHERE g.po_id = $1 AND g.status = 'posted' AND l.item_id IS NOT NULL GROUP BY l.item_id)
     SELECT COALESCE(o.item_id, r.item_id) AS item_id, COALESCE(i.name, o.description) AS item, i.unit,
            COALESCE(o.qty, 0)::numeric(12,3) AS ordered, COALESCE(r.qty, 0)::numeric(12,3) AS received, round(o.price, 4) AS po_price
     FROM ordered o FULL JOIN received r ON r.item_id = o.item_id LEFT JOIN items i ON i.id = COALESCE(o.item_id, r.item_id)`,
    [inv.po_id]
  );
  const { rows: grns } = await db.query("SELECT grn_no FROM goods_receipts WHERE po_id = $1 AND status = 'posted' ORDER BY id", [inv.po_id]);
  const byItem = new Map(rows.map((r) => [r.item_id, { ...r, invoiced: 0, inv_price: null }]));
  for (const l of inv.lines) {
    if (!l.item_id) continue;
    if (!byItem.has(l.item_id)) byItem.set(l.item_id, { item_id: l.item_id, item: l.item_name, unit: l.item_unit, ordered: 0, received: 0, po_price: null, invoiced: 0 });
    const m = byItem.get(l.item_id);
    m.invoiced = round4(m.invoiced + (l.effective_stock_qty || 0));
    m.inv_price = l.cost_per_stock_unit;
  }
  inv.matching = { po_no: po[0].po_no, po_status: po[0].status, deliveries: grns.map((g) => g.grn_no), lines: [...byItem.values()] };
  inv.stock_already_received = grns.length > 0;
  for (const m of inv.matching.lines) {
    const basis = grns.length ? m.received : m.ordered;
    if (m.invoiced > basis + 0.001) inv.checks.push(`${m.item}: invoiced ${m.invoiced} ${m.unit || ""} but ${grns.length ? "received" : "ordered"} ${basis}`);
    if (m.po_price > 0 && m.inv_price != null && Math.abs(m.inv_price - m.po_price) / m.po_price > 0.02) {
      inv.checks.push(`${m.item}: price ${m.inv_price} differs from the order (${m.po_price}) per ${m.unit || "unit"}`);
    }
  }
  if (grns.length && inv.receive_stock) inv.checks.push(`Stock for ${po[0].po_no} was already received (${grns.map((g) => g.grn_no).join(", ")}), so this invoice won't add it again`);
}

// ---------- list ----------

router.get("/invoices", requirePerm("invoices.view"), async (req, res) => {
  const q = req.query;
  const params = [];
  const where = [];
  const add = (sql, v) => {
    params.push(v);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (q.status) add("v.status = ?", String(q.status));
  if (q.kind) add("v.kind = ?", String(q.kind));
  if (q.supplier_id) add("v.supplier_id = ?", Number(q.supplier_id));
  if (q.category) add("v.category = ?", String(q.category));
  if (q.from) add("COALESCE(v.invoice_date, v.created_at::date) >= ?", parseDate(String(q.from)));
  if (q.to) add("COALESCE(v.invoice_date, v.created_at::date) <= ?", parseDate(String(q.to)));
  if (q.q) add("(v.supplier_name ILIKE ? OR v.invoice_no ILIKE $" + (params.length + 1) + " OR v.notes ILIKE $" + (params.length + 1) + ")", `%${q.q}%`);
  const { rows } = await pool.query(
    `SELECT v.id, v.kind, v.status, v.supplier_id, v.supplier_name, v.invoice_no, v.invoice_date, v.due_date, v.category,
            v.total, v.receive_stock, v.created_by, v.created_at, v.approved_by, v.ocr_confidence, ${PAID_SQL} AS paid,
            (SELECT count(*)::int FROM documents d WHERE d.invoice_id = v.id) AS files
     FROM invoices v ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY COALESCE(v.invoice_date, v.created_at::date) DESC, v.id DESC LIMIT 500`,
    params
  );
  if (!can(req.user.role, "payments.view")) return res.json(rows.map((r) => hidePayments(req, decorate(r))));
  let list = rows.map(decorate);
  if (q.payment === "unpaid") list = list.filter((r) => r.payment_status === "unpaid" || r.payment_status === "partial");
  if (q.payment === "overdue") list = list.filter((r) => r.overdue);
  res.json(list);
});

router.get("/invoices/:id", requirePerm("invoices.view"), async (req, res) => {
  res.json(hidePayments(req, await loadInvoice(pool, req, idParam(req.params.id))));
});

// Suggest stock items for invoice line descriptions (saved supplier wording first, then name similarity).
router.post("/invoices/match-lines", requirePerm("invoices.edit"), async (req, res) => {
  const supplierId = Number(req.body?.supplier_id) || null;
  const descs = Array.isArray(req.body?.descriptions) ? req.body.descriptions.slice(0, 100) : [];
  const { rows: items } = await pool.query("SELECT id, name, sku, unit FROM items WHERE active");
  const { rows: maps } = supplierId
    ? await pool.query("SELECT description, item_id FROM supplier_item_map WHERE supplier_id = $1", [supplierId])
    : { rows: [] };
  const mapBy = new Map(maps.map((m) => [m.description, m.item_id]));
  const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9฀-๿ ]+/g, " ").split(/\s+/).filter((w) => w.length > 1));
  const result = descs.map((d) => {
    const key = String(d || "").trim().toLowerCase();
    if (mapBy.has(key)) return { item_id: mapBy.get(key), how: "saved" };
    const sku = items.find((i) => i.sku && key.includes(i.sku.toLowerCase()));
    if (sku) return { item_id: sku.id, how: "sku" };
    const dw = words(key);
    let best = null;
    for (const i of items) {
      const iw = words(i.name);
      if (!iw.size) continue;
      let hit = 0;
      for (const w of iw) if (dw.has(w)) hit++;
      const score = hit / iw.size;
      if (score > (best?.score || 0)) best = { item_id: i.id, score };
    }
    return best && best.score >= 0.5 ? { item_id: best.item_id, how: "name", score: Math.round(best.score * 100) } : null;
  });
  res.json(result);
});

// ---------- create / edit ----------

router.post("/invoices", requirePerm("invoices.edit"), async (req, res) => {
  const b = req.body || {};
  const h = headerInput(b);
  const lines = linesInput(b.lines) || [];
  const docIds = Array.isArray(b.document_ids) ? b.document_ids.map(Number).filter(Boolean) : [];
  const inv = await withTransaction(async (db) => {
    await fillDefaults(db, h);
    h.created_by = req.user.username;
    h.accounting_date = h.accounting_date || h.invoice_date || null;
    const keys = Object.keys(h);
    const { rows } = await db.query(
      `INSERT INTO invoices (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      Object.values(h)
    );
    const id = rows[0].id;
    await writeLines(db, id, lines);
    for (const [i, docId] of docIds.entries()) {
      await db.query("UPDATE documents SET invoice_id = $1, page_no = $2 WHERE id = $3 AND invoice_id IS NULL", [id, i + 1, docId]);
    }
    await audit(db, req.user, "invoice.create", "invoice", id, { supplier: h.supplier_name, invoice_no: h.invoice_no, total: h.total, ocr_confidence: h.ocr_confidence });
    return loadInvoice(db, req, id);
  });
  res.status(201).json(hidePayments(req, inv));
});

router.put("/invoices/:id", requirePerm("invoices.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const h = headerInput(b);
  const lines = linesInput(b.lines);
  const docIds = Array.isArray(b.document_ids) ? b.document_ids.map(Number).filter(Boolean) : null;
  const inv = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM invoices WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Invoice not found");
    const before = rows[0];
    if (!["review", "pending_approval"].includes(before.status)) {
      // Posted invoices are locked; only notes and category can be changed.
      for (const k of Object.keys(h)) if (!["notes", "category"].includes(k)) delete h[k];
      if (lines || docIds) throw new HttpError(400, "This invoice is posted and locked. Void it and enter a new one to correct it.");
    }
    await fillDefaults(db, h, before);
    if (h.duplicate_ok && !can(req.user.role, "invoices.approve")) delete h.duplicate_ok;
    const keys = Object.keys(h);
    if (keys.length) {
      await db.query(
        `UPDATE invoices SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1}`,
        [...Object.values(h), id]
      );
    }
    if (lines) await writeLines(db, id, lines);
    if (docIds) {
      await db.query("UPDATE documents SET invoice_id = NULL WHERE invoice_id = $1 AND NOT (id = ANY($2::int[]))", [id, docIds]);
      for (const [i, docId] of docIds.entries()) {
        await db.query("UPDATE documents SET invoice_id = $1, page_no = $2 WHERE id = $3 AND (invoice_id IS NULL OR invoice_id = $1)", [id, i + 1, docId]);
      }
    }
    const changes = {};
    for (const k of keys) {
      if (k === "ocr_text" || k === "ocr_fields") continue;
      if (String(before[k] ?? "") !== String(h[k] ?? "")) changes[k] = { from: before[k], to: h[k] };
    }
    if (lines) changes.lines = lines.length;
    await audit(db, req.user, "invoice.update", "invoice", id, changes);
    return loadInvoice(db, req, id);
  });
  res.json(hidePayments(req, inv));
});

// Checked by a person: move to approval.
router.post("/invoices/:id/submit", requirePerm("invoices.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const inv = await withTransaction(async (db) => {
    const cur = await loadInvoice(db, req, id);
    if (cur.status !== "review") throw new HttpError(400, "Only invoices waiting for review can be submitted");
    const blocking = cur.checks.filter((c) => /missing$/.test(c) && !/file attached|Invoice number/.test(c));
    if (blocking.length) throw new HttpError(400, blocking.join(". "));
    await db.query("UPDATE invoices SET status = 'pending_approval', verified_by = $1, verified_at = now(), updated_at = now() WHERE id = $2", [req.user.username, id]);
    await audit(db, req.user, "invoice.verify", "invoice", id);
    return loadInvoice(db, req, id);
  });
  res.json(hidePayments(req, inv));
});

// Approve and post: creates the payable and, when chosen, the stock receipts.
router.post("/invoices/:id/approve", requirePerm("invoices.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const inv = await withTransaction(async (db) => {
    await db.query("SELECT id FROM invoices WHERE id = $1 FOR UPDATE", [id]);
    const cur = await loadInvoice(db, req, id);
    if (!["review", "pending_approval"].includes(cur.status)) throw new HttpError(400, "This invoice is already posted or closed");
    const blocking = cur.checks.filter((c) => /missing$/.test(c) && !/file attached|Invoice number/.test(c));
    if (blocking.length) throw new HttpError(400, blocking.join(". "));
    if (cur.duplicates.length && !cur.duplicate_ok && !req.body?.duplicate_ok) {
      throw new HttpError(409, `This looks like a duplicate of invoice #${cur.duplicates[0].id} (${cur.duplicates[0].why}). Tick “Not a duplicate” to approve anyway.`);
    }
    let received = 0;
    if (cur.receive_stock && cur.kind !== "credit_note" && !cur.stock_already_received) {
      for (const l of cur.lines) {
        if (!l.item_id || !(l.effective_stock_qty > 0)) continue;
        await moveStock(db, l.item_id, l.effective_stock_qty, {
          reason: "invoice", unitCost: l.cost_per_stock_unit, username: req.user.username,
          note: `${cur.supplier_name || "Supplier"} ${cur.invoice_no || "#" + id}`, refType: "invoice", refId: id,
          batch: l.batch, exp: l.exp,
        });
        received++;
      }
    }
    if (cur.supplier_id) {
      for (const l of cur.lines) {
        if (!l.item_id || !l.description) continue;
        await db.query(
          `INSERT INTO supplier_item_map (supplier_id, description, item_id) VALUES ($1, $2, $3)
           ON CONFLICT (supplier_id, description) DO UPDATE SET item_id = EXCLUDED.item_id, updated_at = now()`,
          [cur.supplier_id, l.description.trim().toLowerCase(), l.item_id]
        );
      }
    }
    await db.query(
      `UPDATE invoices SET status = 'posted', approved_by = $1, approved_at = now(), updated_at = now(),
         verified_by = COALESCE(verified_by, $1), verified_at = COALESCE(verified_at, now()),
         duplicate_ok = duplicate_ok OR $3 WHERE id = $2`,
      [req.user.username, id, !!req.body?.duplicate_ok]
    );
    if (cur.kind === "receipt" && cur.paid === 0 && cur.total > 0) {
      await db.query(
        "INSERT INTO payments (invoice_id, paid_on, amount, method, note, created_by) VALUES ($1, $2, $3, $4, 'Paid on receipt', $5)",
        [id, cur.invoice_date || new Date().toISOString().slice(0, 10), cur.total, cur.paid_method || "cash", req.user.username]
      );
    }
    await audit(db, req.user, "invoice.approve", "invoice", id, {
      total: cur.total, stock_lines_received: received, duplicate_override: cur.duplicates.length > 0,
      stock_skipped_already_received: cur.receive_stock && cur.stock_already_received ? true : undefined,
    });
    return loadInvoice(db, req, id);
  });
  recordCostsLater(`Invoice ${inv.invoice_no || "#" + id} approved`, req.user.username);
  res.json(hidePayments(req, inv));
});

router.post("/invoices/:id/reject", requirePerm("invoices.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  const { rowCount } = await pool.query(
    "UPDATE invoices SET status = 'rejected', reject_reason = $1, updated_at = now() WHERE id = $2 AND status IN ('review', 'pending_approval')",
    [reason, id]
  );
  if (!rowCount) throw new HttpError(400, "Only invoices that are not yet posted can be rejected");
  await audit(null, req.user, "invoice.reject", "invoice", id, { reason });
  res.json(await loadInvoice(pool, req, id));
});

// Send back to review (e.g. rejected by mistake or needs correction before approval).
router.post("/invoices/:id/reopen", requirePerm("invoices.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rowCount } = await pool.query(
    "UPDATE invoices SET status = 'review', updated_at = now() WHERE id = $1 AND status IN ('pending_approval', 'rejected')",
    [id]
  );
  if (!rowCount) throw new HttpError(400, "Only pending or rejected invoices can be reopened");
  await audit(null, req.user, "invoice.reopen", "invoice", id);
  res.json(await loadInvoice(pool, req, id));
});

// Void a posted invoice: reverses its stock receipts with new ledger entries. Payments must be removed first.
router.post("/invoices/:id/void", requirePerm("invoices.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  const inv = await withTransaction(async (db) => {
    await db.query("SELECT id FROM invoices WHERE id = $1 FOR UPDATE", [id]);
    const cur = await loadInvoice(db, req, id);
    if (cur.status !== "posted") throw new HttpError(400, "Only posted invoices can be voided");
    if (cur.paid > 0) throw new HttpError(400, "Remove the payments on this invoice first");
    const { rows: moves } = await db.query(
      "SELECT item_id, sum(change) AS qty FROM stock_movements WHERE ref_type = 'invoice' AND ref_id = $1 AND item_id IS NOT NULL GROUP BY item_id",
      [id]
    );
    for (const m of moves) {
      if (!(m.qty > 0)) continue;
      const { rows: it } = await db.query("SELECT qty, name FROM items WHERE id = $1", [m.item_id]);
      if (!it.length) continue;
      if (it[0].qty < m.qty) throw new HttpError(400, `Can't reverse: only ${it[0].qty} of ${it[0].name} left in stock`);
      await moveStock(db, m.item_id, -m.qty, { reason: "correction", note: `Void invoice #${id}: ${reason}`, username: req.user.username, refType: "invoice", refId: id });
    }
    await db.query("UPDATE invoices SET status = 'void', reject_reason = $1, updated_at = now() WHERE id = $2", [reason, id]);
    await audit(db, req.user, "invoice.void", "invoice", id, { reason });
    return loadInvoice(db, req, id);
  });
  res.json(hidePayments(req, inv));
});

// ---------- payments ----------

router.post("/invoices/:id/payments", requirePerm("payments.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const amount = parseNumber(b.amount, "amount", { required: true });
  if (!(amount > 0)) throw new HttpError(400, "Amount must be above zero");
  const paidOn = parseDate(b.paid_on, "payment date") || new Date().toISOString().slice(0, 10);
  const method = METHODS.includes(b.method) ? b.method : "bank_transfer";
  const inv = await withTransaction(async (db) => {
    await db.query("SELECT id FROM invoices WHERE id = $1 FOR UPDATE", [id]);
    const cur = await loadInvoice(db, req, id);
    if (cur.status !== "posted") throw new HttpError(400, "Approve the invoice before recording a payment");
    if (amount > cur.balance + 0.005) throw new HttpError(400, `Only RM ${cur.balance.toFixed(2)} is outstanding`);
    const docId = Number(b.document_id) || null;
    const { rows } = await db.query(
      "INSERT INTO payments (invoice_id, paid_on, amount, method, reference, document_id, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [id, paidOn, amount, method, textOrNull(b.reference), docId, textOrNull(b.note), req.user.username]
    );
    if (docId) await db.query("UPDATE documents SET invoice_id = $1, page_no = 1000 + $2 WHERE id = $3 AND invoice_id IS NULL", [id, rows[0].id, docId]);
    await audit(db, req.user, "payment.create", "invoice", id, { amount, method, paid_on: paidOn });
    return loadInvoice(db, req, id);
  });
  res.status(201).json(hidePayments(req, inv));
});

router.delete("/payments/:id", requirePerm("payments.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("DELETE FROM payments WHERE id = $1 RETURNING invoice_id, amount, paid_on, method", [id]);
  if (!rows.length) throw new HttpError(404, "Payment not found");
  await audit(null, req.user, "payment.delete", "invoice", rows[0].invoice_id, rows[0]);
  res.status(204).end();
});

router.get("/meta/invoices", async (req, res) => {
  const s = await getSettings();
  res.json({ kinds: KINDS, methods: METHODS, categories: s.expense_categories || [], departments: s.departments || [] });
});

module.exports = router;
