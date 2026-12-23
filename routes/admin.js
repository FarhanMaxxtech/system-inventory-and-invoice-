// Users, settings, audit log, owner dashboard and reports.
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("../db");
const { HttpError, text, parseDate, round2, ROLES, can, mayManageRole, requirePerm, audit, getSettings, idParam, forgetUser } = require("../lib/core");
const { WASTE_REASONS, stockAsOf } = require("../lib/stock");
const { supplierScores } = require("./purchasing");

const router = express.Router();
const EXPIRY_WARNING_DAYS = Number(process.env.EXPIRY_WARNING_DAYS) || 14;

// ---------- users ----------

router.get("/users", requirePerm("users.manage"), async (req, res) => {
  const { rows } = await pool.query("SELECT id, username, full_name, role, active, created_at, last_login_at FROM users ORDER BY active DESC, username");
  res.json(rows);
});

router.post("/users", requirePerm("users.manage"), async (req, res) => {
  const username = text(req.body?.username).toLowerCase();
  const password = req.body?.password;
  const role = ROLES[req.body?.role] ? req.body.role : "staff";
  if (!mayManageRole(req.user.role, role)) throw new HttpError(403, "Only the owner can add a manager or owner login");
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new HttpError(400, "Username must be 3-32 letters, numbers, dots, dashes or underscores");
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 200) {
    throw new HttpError(400, "Password must be at least 8 characters");
  }
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (username, password_hash, role, full_name) VALUES ($1, $2, $3, $4) RETURNING id, username, full_name, role, active, created_at",
      [username, await bcrypt.hash(password, 10), role, text(req.body?.full_name) || null]
    );
    await audit(null, req.user, "user.create", "user", rows[0].id, { username, role });
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "That username is taken");
    throw err;
  }
});

// Change role, name, active flag or reset password.
router.put("/users/:id", requirePerm("users.manage"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const { rows: found } = await pool.query("SELECT id, username, role, active, full_name FROM users WHERE id = $1", [id]);
  if (!found.length) throw new HttpError(404, "User not found");
  const before = found[0];
  const next = { role: before.role, active: before.active, full_name: before.full_name };
  if (b.role !== undefined) {
    if (!ROLES[b.role]) throw new HttpError(400, "Unknown role");
    next.role = b.role;
  }
  if (!mayManageRole(req.user.role, before.role) || !mayManageRole(req.user.role, next.role)) {
    throw new HttpError(403, "Only the owner can change manager and owner logins");
  }
  if (b.active !== undefined) next.active = !!b.active;
  if (b.full_name !== undefined) next.full_name = text(b.full_name) || null;
  if (id === req.user.sub && (next.role !== "admin" || !next.active)) {
    throw new HttpError(400, "You cannot remove your own admin access");
  }
  if (b.password && (typeof b.password !== "string" || b.password.length < 8 || b.password.length > 200)) {
    throw new HttpError(400, "Password must be at least 8 characters");
  }
  await pool.query("UPDATE users SET role = $1, active = $2, full_name = $3 WHERE id = $4", [next.role, next.active, next.full_name, id]);
  if (b.password) {
    // A reset signs the person out on every device, so the old password's logins stop working.
    await pool.query("UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2", [await bcrypt.hash(b.password, 10), id]);
  }
  forgetUser(id);
  await audit(null, req.user, "user.update", "user", id, {
    username: before.username,
    role: next.role !== before.role ? { from: before.role, to: next.role } : undefined,
    active: next.active !== before.active ? next.active : undefined,
    password_reset: b.password ? true : undefined,
  });
  res.json({ id, username: before.username, ...next });
});

router.delete("/users/:id", requirePerm("users.manage"), async (req, res) => {
  const id = idParam(req.params.id);
  if (id === req.user.sub) throw new HttpError(400, "You cannot delete your own account");
  const { rows: found } = await pool.query("SELECT role FROM users WHERE id = $1", [id]);
  if (found.length && !mayManageRole(req.user.role, found[0].role)) throw new HttpError(403, "Only the owner can delete manager and owner logins");
  const { rows } = await pool.query("DELETE FROM users WHERE id = $1 RETURNING username", [id]);
  forgetUser(id);
  if (!rows.length) throw new HttpError(404, "User not found");
  await audit(null, req.user, "user.delete", "user", id, { username: rows[0].username });
  res.status(204).end();
});

router.get("/meta/roles", (req, res) => res.json(ROLES));

// ---------- settings ----------

router.get("/settings", async (req, res) => {
  res.json(await getSettings());
});

const EDITABLE = {
  company_name: (v) => text(v) || "Cheevit Cheeva",
  legal_name: (v) => text(v),
  count_variance_value_limit: (v) => Math.max(0, Number(v) || 0),
  po_approval_limit: (v) => Math.max(0, Number(v) || 0),
  target_food_cost_pct: (v) => Math.min(100, Math.max(1, Number(v) || 30)),
  grn_price_variance_pct: (v) => Math.max(0, Number(v) || 0),
  invoice_price_variance_pct: (v) => Math.max(0, Number(v) || 0),
  expense_categories: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
  cash_in_categories: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
  cash_out_categories: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
  cash_hold_limit: (v) => Math.max(0, Number(v) || 0),
  cash_bankin_step: (v) => Math.max(0.01, Number(v) || 1),
  departments: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
  company_address: (v) => text(v),
  employer_epf_no: (v) => text(v),
  employer_socso_no: (v) => text(v),
  employer_tax_no: (v) => text(v),
  min_wage_monthly: (v) => Math.max(0, Number(v) || 0),
  min_wage_hourly: (v) => Math.max(0, Number(v) || 0),
  max_ot_hours_month: (v) => Math.max(0, Number(v) || 104),
  late_grace_mins: (v) => Math.max(0, Math.round(Number(v) || 0)),
  eotm_weights: (v) => {
    if (!v || typeof v !== "object") return undefined;
    const out = {};
    for (const k of ["attendance", "service", "teamwork", "quality", "productivity", "initiative", "manager"]) out[k] = Math.max(0, Number(v[k]) || 0);
    return Object.values(out).some((x) => x > 0) ? out : undefined;
  },
  eotm_min_service_days: (v) => Math.max(0, Math.round(Number(v) || 0)),
  loyalty_points_per_rm: (v) => Math.max(0, Number(v) || 0),
  loyalty_referral_bonus: (v) => Math.max(0, Math.round(Number(v) || 0)),
  loyalty_birthday_bonus: (v) => Math.max(0, Math.round(Number(v) || 0)),
  loyalty_tiers: (v) => (Array.isArray(v) ? v.map((t) => ({ name: text(t.name), min: Math.max(0, Number(t.min) || 0) })).filter((t) => t.name) : undefined),
};

// Pay rules, employer numbers and cash flow settings belong to the owner.
const FINANCE_SETTINGS = ["cash_in_categories", "cash_out_categories", "cash_hold_limit", "cash_bankin_step", "employer_epf_no", "employer_socso_no",
  "employer_tax_no", "min_wage_monthly", "min_wage_hourly", "max_ot_hours_month"];

router.put("/settings", requirePerm("settings.edit"), async (req, res) => {
  const b = req.body || {};
  const before = await getSettings();
  for (const [key, clean] of Object.entries(EDITABLE)) {
    if (b[key] === undefined) continue;
    if (FINANCE_SETTINGS.includes(key) && !can(req.user.role, "settings.finance")) continue;
    const value = clean(b[key]);
    if (value === undefined) continue;
    await pool.query(
      `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), req.user.username]
    );
    if (JSON.stringify(before[key]) !== JSON.stringify(value)) {
      await audit(null, req.user, "settings.update", "setting", key, { from: before[key], to: value });
    }
  }
  res.json(await getSettings());
});

// ---------- audit ----------

router.get("/audit", requirePerm("audit.view"), async (req, res) => {
  const params = [Math.min(Number(req.query.limit) || 200, 1000)];
  const where = [];
  if (req.query.entity) {
    params.push(String(req.query.entity));
    where.push(`entity = $${params.length}`);
  }
  if (req.query.entity_id) {
    params.push(String(req.query.entity_id));
    where.push(`entity_id = $${params.length}`);
  }
  if (req.query.username) {
    params.push(String(req.query.username).toLowerCase());
    where.push(`username = $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT $1`,
    params
  );
  res.json(rows);
});

// ---------- dashboard ----------

router.get("/dashboard", requirePerm("dashboard.view"), async (req, res) => {
  const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0];
  const many = async (sql, params = []) => (await pool.query(sql, params)).rows;
  // All dashboard numbers are fetched at the same time, not one after another.
  const [stock, waste, topWaste, inv, byCat, counts, purchasing, ops, monthly, cash] = await Promise.all([
    one(
    `SELECT COALESCE(sum(qty * avg_cost), 0)::numeric(14,2) AS stock_value,
            count(*) FILTER (WHERE qty = 0)::int AS out_of_stock,
            count(*) FILTER (WHERE qty > 0 AND qty <= min)::int AS low_stock,
            count(*) FILTER (WHERE avg_cost = 0)::int AS items_without_cost,
            COALESCE(sum(qty * avg_cost) FILTER (WHERE exp IS NOT NULL AND exp <= current_date + $1::int), 0)::numeric(14,2) AS near_expiry_value,
            count(*) FILTER (WHERE exp IS NOT NULL AND exp <= current_date + $1::int)::int AS near_expiry_items
     FROM items WHERE active`,
    [EXPIRY_WARNING_DAYS]
  ),
    one(
    `SELECT COALESCE(-sum(value), 0)::numeric(14,2) AS wastage_mtd, count(*)::int AS wastage_entries
     FROM stock_movements WHERE reason = ANY($1) AND created_at >= date_trunc('month', now())`,
    [WASTE_REASONS]
  ),
    many(
    `SELECT item_name, (-sum(value))::numeric(14,2) AS value, (-sum(change))::numeric(12,2) AS qty
     FROM stock_movements WHERE reason = ANY($1) AND created_at >= date_trunc('month', now())
     GROUP BY item_name ORDER BY 2 DESC NULLS LAST LIMIT 5`,
    [WASTE_REASONS]
  ),
    one(
    `WITH x AS (
       SELECT v.*, (CASE WHEN kind = 'credit_note' THEN -1 ELSE 1 END) AS sign,
              v.total - COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS bal
       FROM invoices v)
     SELECT
       count(*) FILTER (WHERE status = 'review')::int AS to_review,
       count(*) FILTER (WHERE status = 'pending_approval')::int AS to_approve,
       COALESCE(sum(sign * bal) FILTER (WHERE status = 'posted'), 0)::numeric(14,2) AS unpaid_total,
       count(*) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0)::int AS unpaid_count,
       COALESCE(sum(bal) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date < current_date), 0)::numeric(14,2) AS overdue_total,
       count(*) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date < current_date)::int AS overdue_count,
       COALESCE(sum(bal) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date BETWEEN current_date AND current_date + 7), 0)::numeric(14,2) AS due_7d,
       COALESCE(sum(sign * total) FILTER (WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) >= date_trunc('month', current_date)), 0)::numeric(14,2) AS expenses_mtd
     FROM x`
  ),
    many(
    `SELECT COALESCE(category, 'Uncategorised') AS category,
            sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
     FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) >= date_trunc('month', current_date)
     GROUP BY 1 ORDER BY 2 DESC`
  ),
    one("SELECT count(*) FILTER (WHERE status = 'submitted')::int AS counts_to_approve, count(*) FILTER (WHERE status = 'open')::int AS counts_open FROM stock_counts"),
    one(
    `SELECT (SELECT count(*)::int FROM purchase_orders WHERE status = 'submitted') AS pos_to_approve,
            (SELECT count(*)::int FROM purchase_orders WHERE status IN ('approved','sent','partial')) AS pos_open,
            (SELECT count(*)::int FROM purchase_orders WHERE status IN ('approved','sent','partial') AND expected_date < current_date) AS pos_late,
            (SELECT count(*)::int FROM goods_receipts WHERE status = 'pending_approval') AS deliveries_to_approve,
            (SELECT count(*)::int FROM leave_requests WHERE status = 'pending') AS leave_to_approve,
            (SELECT count(*)::int FROM attendance WHERE status = 'pending') AS attendance_to_approve`
  ),
    require("./ops").opsAlerts(),
    many(
    `SELECT to_char(m, 'YYYY-MM') AS month,
       COALESCE((SELECT sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END) FROM invoices
                 WHERE status = 'posted' AND date_trunc('month', COALESCE(accounting_date, invoice_date)) = m), 0)::numeric(14,2) AS expenses,
       COALESCE((SELECT -sum(value) FROM stock_movements WHERE reason = ANY($1) AND date_trunc('month', created_at) = m), 0)::numeric(14,2) AS wastage
     FROM generate_series(date_trunc('month', current_date) - interval '5 months', date_trunc('month', current_date), interval '1 month') m
     ORDER BY m`,
    [WASTE_REASONS]
  ),
    require("./cash").cashAlerts(),
  ]);
  const out = { ...cash, ...stock, ...waste, ...inv, ...counts, ...purchasing, ...ops, top_waste: topWaste, expenses_by_category: byCat, monthly, expiry_warning_days: EXPIRY_WARNING_DAYS };
  if (!can(req.user.role, "cash.view")) for (const k of Object.keys(cash)) delete out[k];
  if (!can(req.user.role, "reports.finance")) {
    for (const k of ["unpaid_total", "unpaid_count", "overdue_total", "overdue_count", "due_7d", "expenses_mtd", "expenses_by_category"]) delete out[k];
    out.monthly = monthly.map(({ expenses, ...m }) => m);
  }
  res.json(out);
});

// ---------- reports ----------

// Today's date in Malaysia (YYYY-MM-DD).
const todayMY = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kuala_Lumpur" });

function range(q) {
  const today = new Date().toISOString().slice(0, 10);
  const from = parseDate(q.from ? String(q.from) : undefined) || `${today.slice(0, 7)}-01`;
  const to = parseDate(q.to ? String(q.to) : undefined) || today;
  // "As of" reports: one date, today by default, never in the future.
  const asked = parseDate(q.date ? String(q.date) : undefined);
  const date = asked && asked < todayMY() ? asked : todayMY();
  return { from, to, date };
}

// Each report returns { title, columns: [[key, label, type]], rows, totals? }.
const REPORTS = {
  stock_on_hand: {
    title: "Stock on hand & valuation",
    perm: "costs.view",
    asOf: true,
    async run({ date }) {
      const rows = (await stockAsOf(pool, date)).map(({ id, ...r }) => ({ ...r, value: round2(r.qty * r.avg_cost) }));
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["sku", "SKU"], ["location", "Location"], ["qty", "Qty", "num"], ["unit", "Unit"],
          ["batch", "Batch"], ["exp", "Expiry", "date"], ["avg_cost", "Avg cost", "money4"], ["value", "Value", "money"], ["supplier", "Supplier"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) },
        ...(date < todayMY() ? { note: "Qty, avg cost and value are as at the end of the chosen day. Batch, expiry, location and supplier show today's details." } : {}),
      };
    },
  },
  valuation_by_category: {
    title: "Inventory valuation by category",
    perm: "costs.view",
    asOf: true,
    async run({ date }) {
      const byCat = new Map();
      for (const r of await stockAsOf(pool, date)) {
        const c = byCat.get(r.cat) || byCat.set(r.cat, { cat: r.cat, items: 0, value: 0 }).get(r.cat);
        c.items += 1;
        c.value += r.qty * r.avg_cost;
      }
      const rows = [...byCat.values()].map((c) => ({ ...c, value: round2(c.value) })).sort((a, b) => b.value - a.value);
      return { columns: [["cat", "Category"], ["items", "Items", "num"], ["value", "Value", "money"]], rows, totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) } };
    },
  },
  movements: {
    title: "Stock movement ledger",
    dated: true,
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT created_at, item_name, reason, change, qty_after, unit_cost, value, department, note, username
         FROM stock_movements WHERE created_at >= $1::date AND created_at < $2::date + 1 ORDER BY created_at, id`,
        [from, to]
      );
      return {
        columns: [["created_at", "When", "datetime"], ["item_name", "Item"], ["reason", "Type"], ["change", "Change", "num"], ["qty_after", "After", "num"],
          ["unit_cost", "Unit cost", "money4"], ["value", "Value", "money"], ["department", "Dept"], ["note", "Note"], ["username", "By"]],
        rows,
      };
    },
  },
  low_stock: {
    title: "Low / out of stock & reorder suggestions",
    async run() {
      const { rows } = await pool.query(
        `WITH use AS (
           SELECT item_id, -sum(change) / 30.0 AS daily FROM stock_movements
           WHERE change < 0 AND reason NOT IN ('correction', 'count') AND created_at >= now() - interval '30 days' GROUP BY item_id)
         SELECT i.cat, i.name, i.qty, i.unit, i.min, round(COALESCE(u.daily, 0), 2) AS daily_use,
                CASE WHEN COALESCE(u.daily, 0) > 0 THEN round(i.qty / u.daily, 1) END AS days_left,
                GREATEST(COALESCE(i.reorder_qty, 0), COALESCE(i.max_qty, i.min * 2) - i.qty, i.min - i.qty + 1)::numeric(12,2) AS suggested_order,
                s.name AS supplier
         FROM items i LEFT JOIN use u ON u.item_id = i.id LEFT JOIN suppliers s ON s.id = i.supplier_id
         WHERE i.active AND (i.qty <= i.min OR (u.daily > 0 AND i.qty / u.daily <= COALESCE(i.lead_time_days, 3)))
         ORDER BY i.qty = 0 DESC, days_left NULLS LAST, i.cat, i.name`
      );
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["qty", "Qty", "num"], ["unit", "Unit"], ["min", "Min", "num"], ["daily_use", "Avg daily use", "num"],
          ["days_left", "Days left", "num"], ["suggested_order", "Suggested order", "num"], ["supplier", "Supplier"]],
        rows,
      };
    },
  },
  expiry: {
    title: "Expiry & near-expiry",
    async run() {
      const { rows } = await pool.query(
        `SELECT cat, name, batch, exp, (exp - current_date) AS days, qty, unit, round(qty * avg_cost, 2) AS value_at_risk,
                CASE WHEN exp < current_date THEN 'Remove / write off' WHEN exp - current_date <= 3 THEN 'Use first today'
                     ELSE 'Use first (FEFO)' END AS action
         FROM items WHERE active AND exp IS NOT NULL AND exp <= current_date + $1::int AND qty > 0 ORDER BY exp`,
        [Math.max(EXPIRY_WARNING_DAYS, 30)]
      );
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["batch", "Batch"], ["exp", "Expiry", "date"], ["days", "Days", "num"], ["qty", "Qty", "num"],
          ["unit", "Unit"], ["value_at_risk", "Value at risk", "money"], ["action", "Action"]],
        rows,
        totals: { value_at_risk: round2(rows.reduce((s, r) => s + r.value_at_risk, 0)) },
      };
    },
  },
  wastage: {
    title: "Wastage by item & reason",
    dated: true,
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT item_name, reason, (-sum(change))::numeric(12,2) AS qty, (-sum(value))::numeric(14,2) AS value, count(*)::int AS entries,
                string_agg(DISTINCT username, ', ') AS staff
         FROM stock_movements WHERE reason = ANY($3) AND created_at >= $1::date AND created_at < $2::date + 1
         GROUP BY item_name, reason ORDER BY value DESC NULLS LAST`,
        [from, to, WASTE_REASONS]
      );
      return {
        columns: [["item_name", "Item"], ["reason", "Reason"], ["qty", "Qty", "num"], ["value", "Value", "money"], ["entries", "Entries", "num"], ["staff", "Recorded by"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + (r.value || 0), 0)) },
      };
    },
  },
  count_variance: {
    title: "Stock take variance",
    dated: true,
    perm: "reports.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT c.name AS count_name, c.status, c.created_at, l.item_name, l.expected, l.counted, (l.counted - l.expected)::numeric(12,2) AS variance,
                round((l.counted - l.expected) * l.unit_cost, 2) AS variance_value, l.reason, l.counted_by, c.approved_by
         FROM stock_count_lines l JOIN stock_counts c ON c.id = l.count_id
         WHERE c.created_at >= $1::date AND c.created_at < $2::date + 1 AND l.counted IS NOT NULL AND l.counted <> l.expected
         ORDER BY c.created_at DESC, abs((l.counted - l.expected) * l.unit_cost) DESC`,
        [from, to]
      );
      return {
        columns: [["count_name", "Count"], ["status", "Status"], ["item_name", "Item"], ["expected", "Expected", "num"], ["counted", "Counted", "num"],
          ["variance", "Variance", "num"], ["variance_value", "Value", "money"], ["reason", "Reason"], ["counted_by", "Counted by"], ["approved_by", "Approved by"]],
        rows,
        totals: { variance_value: round2(rows.reduce((s, r) => s + (r.variance_value || 0), 0)) },
      };
    },
  },
  price_history: {
    title: "Purchase & price history",
    dated: true,
    perm: "costs.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT * FROM (
           SELECT v.invoice_date, v.supplier_name, v.invoice_no, COALESCE(i.name, l.description) AS item, l.qty, l.unit, l.unit_price, l.line_total
           FROM invoice_lines l JOIN invoices v ON v.id = l.invoice_id LEFT JOIN items i ON i.id = l.item_id
           WHERE v.status = 'posted' AND v.invoice_date BETWEEN $1 AND $2
           UNION ALL
           SELECT g.received_date, s.name, g.grn_no, COALESCE(i.name, l.description), l.received_qty, NULL, l.unit_price, round(l.received_qty * l.unit_price, 2)
           FROM goods_receipt_lines l JOIN goods_receipts g ON g.id = l.grn_id LEFT JOIN suppliers s ON s.id = g.supplier_id
             LEFT JOIN items i ON i.id = l.item_id
           WHERE g.status = 'posted' AND l.received_qty > 0 AND g.received_date BETWEEN $1 AND $2
         ) x ORDER BY item, invoice_date`,
        [from, to]
      );
      return {
        columns: [["invoice_date", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["item", "Item"], ["qty", "Qty", "num"],
          ["unit", "Unit"], ["unit_price", "Unit price", "money4"], ["line_total", "Total", "money"]],
        rows,
      };
    },
  },
  invoice_register: {
    title: "Invoice register",
    dated: true,
    perm: "reports.finance",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT v.id, v.kind, v.status, v.invoice_date, v.supplier_name, v.invoice_no, v.category, v.due_date,
                CASE WHEN v.kind = 'credit_note' THEN -v.total ELSE v.total END AS total,
                COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS paid, v.approved_by
         FROM invoices v WHERE COALESCE(v.invoice_date, v.created_at::date) BETWEEN $1 AND $2 ORDER BY v.invoice_date, v.id`,
        [from, to]
      );
      return {
        columns: [["id", "#", "num"], ["kind", "Type"], ["status", "Status"], ["invoice_date", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice no"],
          ["category", "Category"], ["due_date", "Due", "date"], ["total", "Total", "money"], ["paid", "Paid", "money"], ["approved_by", "Approved by"]],
        rows,
        totals: { total: round2(rows.filter((r) => r.status === "posted").reduce((s, r) => s + r.total, 0)) },
      };
    },
  },
  expenses_by_category: {
    title: "Expenses by category",
    dated: true,
    perm: "reports.finance",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(category, 'Uncategorised') AS category, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total,
                sum(CASE WHEN kind = 'credit_note' THEN -tax ELSE tax END)::numeric(14,2) AS tax
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2
         GROUP BY 1 ORDER BY total DESC`,
        [from, to]
      );
      return {
        columns: [["category", "Category"], ["invoices", "Invoices", "num"], ["tax", "Tax", "money"], ["total", "Total", "money"]],
        rows,
        totals: { total: round2(rows.reduce((s, r) => s + r.total, 0)), tax: round2(rows.reduce((s, r) => s + r.tax, 0)) },
      };
    },
  },
  monthly_expenses: {
    title: "Monthly expense summary",
    perm: "reports.finance",
    async run() {
      const { rows } = await pool.query(
        `SELECT to_char(date_trunc('month', COALESCE(accounting_date, invoice_date)), 'YYYY-MM') AS month, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) IS NOT NULL
         GROUP BY 1 ORDER BY 1 DESC LIMIT 24`
      );
      return { columns: [["month", "Month"], ["invoices", "Invoices", "num"], ["total", "Total", "money"]], rows };
    },
  },
  supplier_spend: {
    title: "Supplier spend",
    dated: true,
    perm: "reports.finance",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(supplier_name, 'Unknown') AS supplier, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2
         GROUP BY 1 ORDER BY total DESC`,
        [from, to]
      );
      const grand = rows.reduce((s, r) => s + r.total, 0);
      rows.forEach((r) => (r.share = grand ? Math.round((r.total / grand) * 1000) / 10 : 0));
      return {
        columns: [["supplier", "Supplier"], ["invoices", "Invoices", "num"], ["total", "Spend", "money"], ["share", "Share %", "num"]],
        rows,
        totals: { total: round2(grand) },
      };
    },
  },
  payables_ageing: {
    title: "Outstanding payables & ageing",
    perm: "reports.finance",
    async run() {
      const { rows } = await pool.query(
        `WITH x AS (
           SELECT v.id, v.supplier_name, v.invoice_no, v.invoice_date, v.due_date,
                  v.total - COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS balance
           FROM invoices v WHERE v.status = 'posted' AND v.kind <> 'credit_note')
         SELECT id, supplier_name, invoice_no, invoice_date, due_date, balance::numeric(14,2),
                CASE WHEN due_date IS NULL OR due_date >= current_date THEN 'Not due'
                     WHEN current_date - due_date <= 30 THEN '1–30 days'
                     WHEN current_date - due_date <= 60 THEN '31–60 days'
                     WHEN current_date - due_date <= 90 THEN '61–90 days' ELSE '90+ days' END AS bucket,
                GREATEST(current_date - due_date, 0) AS days_overdue
         FROM x WHERE balance > 0 ORDER BY due_date NULLS LAST`
      );
      return {
        columns: [["id", "#", "num"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["invoice_date", "Date", "date"], ["due_date", "Due", "date"],
          ["days_overdue", "Days overdue", "num"], ["bucket", "Ageing"], ["balance", "Balance", "money"]],
        rows,
        totals: { balance: round2(rows.reduce((s, r) => s + r.balance, 0)) },
      };
    },
  },
  payments: {
    title: "Payment history",
    dated: true,
    perm: "reports.finance",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT p.paid_on, v.supplier_name, v.invoice_no, p.method, p.reference, p.amount, p.created_by
         FROM payments p JOIN invoices v ON v.id = p.invoice_id WHERE p.paid_on BETWEEN $1 AND $2 ORDER BY p.paid_on, p.id`,
        [from, to]
      );
      return {
        columns: [["paid_on", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["method", "Method"], ["reference", "Reference"],
          ["amount", "Amount", "money"], ["created_by", "Recorded by"]],
        rows,
        totals: { amount: round2(rows.reduce((s, r) => s + r.amount, 0)) },
      };
    },
  },
  tax_summary: {
    title: "Tax summary (SST / service tax on purchases)",
    dated: true,
    perm: "reports.finance",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(supplier_name, 'Unknown') AS supplier, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -subtotal ELSE subtotal END)::numeric(14,2) AS subtotal,
                sum(CASE WHEN kind = 'credit_note' THEN -tax ELSE tax END)::numeric(14,2) AS tax
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2 AND tax <> 0
         GROUP BY 1 ORDER BY tax DESC`,
        [from, to]
      );
      return {
        columns: [["supplier", "Supplier"], ["invoices", "Invoices", "num"], ["subtotal", "Subtotal", "money"], ["tax", "Tax", "money"]],
        rows,
        totals: { tax: round2(rows.reduce((s, r) => s + r.tax, 0)) },
      };
    },
  },
  exceptions: {
    title: "Invoice exceptions (duplicates, missing files, waiting)",
    perm: "invoices.approve",
    async run() {
      const { rows } = await pool.query(
        `SELECT v.id, v.status, v.supplier_name, v.invoice_no, v.invoice_date, v.total,
                concat_ws('; ',
                  CASE WHEN NOT EXISTS (SELECT 1 FROM documents d WHERE d.invoice_id = v.id) THEN 'No file attached' END,
                  CASE WHEN v.duplicate_ok THEN 'Approved as not-a-duplicate' END,
                  CASE WHEN EXISTS (SELECT 1 FROM invoices o WHERE o.id <> v.id AND o.status NOT IN ('void','rejected')
                        AND (o.supplier_id = v.supplier_id OR lower(o.supplier_name) = lower(v.supplier_name))
                        AND lower(trim(o.invoice_no)) = lower(trim(v.invoice_no))) THEN 'Same invoice number twice' END,
                  CASE WHEN v.status IN ('review','pending_approval') AND v.created_at < now() - interval '7 days' THEN 'Waiting over 7 days' END,
                  CASE WHEN v.ocr_confidence IS NOT NULL AND v.ocr_confidence < 70 THEN 'Low OCR confidence' END
                ) AS issues
         FROM invoices v WHERE v.status NOT IN ('void','rejected') ORDER BY v.id DESC`
      );
      return {
        columns: [["id", "#", "num"], ["status", "Status"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["invoice_date", "Date", "date"],
          ["total", "Total", "money"], ["issues", "Issues"]],
        rows: rows.filter((r) => r.issues),
      };
    },
  },
};

Object.assign(REPORTS, {
  menu_costing: {
    title: "Menu costing & margins (recommended prices)",
    perm: "costs.view",
    async run() {
      const { recipeBook } = require("../lib/recipes");
      const target = Number((await getSettings()).target_food_cost_pct) || 30;
      const { rows: items } = await pool.query(
        "SELECT m.id, m.name, m.price, COALESCE(c.name, 'Other') AS category FROM menu_items m LEFT JOIN menu_categories c ON c.id = m.category_id WHERE m.active ORDER BY c.sort, c.name, m.name"
      );
      const rows = [];
      const book = await recipeBook(pool);
      for (const it of items) {
        const found = book.get("menu", it.id);
        const r = found && !found.missing.length ? found : null; // an incomplete cost would look too cheap
        const cost = r ? round2(r.unit_cost) : null;
        const costNew = r ? round2(r.unit_cost_at_last_price) : null;
        rows.push({
          category: it.category, item: it.name, price: it.price, cost, cost_pct: cost != null && it.price ? Math.round((cost / it.price) * 1000) / 10 : null,
          margin: cost != null ? round2(it.price - cost) : null, recommended: cost != null ? round2(cost / (target / 100)) : null,
          cost_at_latest_prices: costNew, flag: !found ? "No recipe" : !r ? `No price for: ${found.missing.join(", ")}` : cost && costNew > cost * 1.05 ? "Ingredient prices went up" : cost / it.price > target / 100 ? `Over ${target}% target` : "",
        });
      }
      return {
        columns: [["category", "Category"], ["item", "Item"], ["price", "Price", "money"], ["cost", "Cost / serving", "money"], ["cost_pct", "Cost %", "num"], ["margin", "Margin", "money"],
          ["recommended", `Price for ${target}% cost`, "money"], ["cost_at_latest_prices", "Cost at latest prices", "money"], ["flag", "Check"]],
        rows,
      };
    },
  },
  open_orders: {
    title: "Open purchase orders",
    perm: "purchasing.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT p.po_no, s.name AS supplier, p.status, p.order_date, p.expected_date, l.description, l.qty, l.received_qty,
                GREATEST(l.qty - l.received_qty, 0) AS outstanding, l.unit, round(GREATEST(l.qty - l.received_qty, 0) * l.unit_price, 2) AS value,
                CASE WHEN p.expected_date < current_date THEN 'Late' ELSE '' END AS late
         FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN purchase_order_lines l ON l.po_id = p.id
         WHERE p.status IN ('submitted','approved','sent','partial') AND NOT l.backordered AND l.received_qty < l.qty
         ORDER BY p.expected_date NULLS LAST, p.id, l.line_no`
      );
      return {
        columns: [["po_no", "PO"], ["supplier", "Supplier"], ["status", "Status"], ["order_date", "Ordered", "date"], ["expected_date", "Expected", "date"], ["late", "Late"],
          ["description", "Item"], ["qty", "Ordered", "num"], ["received_qty", "Received", "num"], ["outstanding", "Outstanding", "num"], ["unit", "Unit"], ["value", "Value", "money"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) },
      };
    },
  },
  deliveries: {
    title: "Deliveries received (GRN log)",
    dated: true,
    perm: "purchasing.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT g.grn_no, g.received_date, s.name AS supplier, p.po_no, g.status, l.description, l.received_qty, l.rejected_qty, l.reject_reason,
                l.unit_price, l.ordered_price, round(l.received_qty * l.unit_price, 2) AS value, l.batch, l.exp, g.received_by
         FROM goods_receipts g JOIN goods_receipt_lines l ON l.grn_id = g.id LEFT JOIN suppliers s ON s.id = g.supplier_id
           LEFT JOIN purchase_orders p ON p.id = g.po_id
         WHERE g.received_date BETWEEN $1 AND $2 ORDER BY g.received_date, g.id, l.id`,
        [from, to]
      );
      return {
        columns: [["grn_no", "Delivery"], ["received_date", "Date", "date"], ["supplier", "Supplier"], ["po_no", "PO"], ["status", "Status"], ["description", "Item"],
          ["received_qty", "Received", "num"], ["rejected_qty", "Rejected", "num"], ["reject_reason", "Reason"], ["unit_price", "Price", "money4"],
          ["ordered_price", "PO price", "money4"], ["value", "Value", "money"], ["batch", "Batch"], ["exp", "Expiry", "date"], ["received_by", "By"]],
        rows,
        totals: { value: round2(rows.filter((r) => r.status === "posted").reduce((s, r) => s + r.value, 0)) },
      };
    },
  },
  supplier_performance: {
    title: "Supplier performance scores",
    perm: "suppliers.view",
    async run() {
      const rows = (await supplierScores()).filter((r) => r.orders > 0);
      return {
        columns: [["supplier", "Supplier"], ["orders", "Orders", "num"], ["on_time_pct", "On time %", "num"], ["complete_pct", "Complete %", "num"],
          ["rejected_pct", "Rejected %", "num"], ["price_change_pct", "Price vs order %", "num"], ["score", "Score /100", "num"]],
        rows,
      };
    },
  },
});

router.get("/reports", (req, res) => {
  res.json(
    Object.entries(REPORTS)
      .filter(([, r]) => can(req.user.role, r.perm || "reports.view"))
      .map(([key, r]) => ({ key, title: r.title, dated: !!r.dated, asOf: !!r.asOf }))
  );
});

router.get("/reports/:name", async (req, res) => {
  const r = REPORTS[req.params.name];
  if (!r) throw new HttpError(404, "Report not found");
  if (!can(req.user.role, r.perm || "reports.view")) throw new HttpError(403, "You don't have access to this report");
  const params = range(req.query);
  const out = await r.run(params);
  const { date, ...period } = params;
  res.json({ key: req.params.name, title: r.title, dated: !!r.dated, ...(r.dated ? period : {}), ...(r.asOf ? { date } : {}), ...out });
});

require("./payroll").addReports(REPORTS);
require("./loyalty").addReports(REPORTS);
require("./eotm").addReports(REPORTS);
REPORTS.operations_log = {
  title: "Checklists, temperatures and maintenance",
  perm: "ops.manage",
  dated: true,
  async run({ from, to }) {
    const { rows } = await pool.query(
      `SELECT d::date AS day,
         (SELECT count(*)::int FROM checklist_runs r WHERE r.day = d::date AND r.status IN ('done','verified')) AS checklists_done,
         (SELECT count(*)::int FROM checklist_runs r WHERE r.day = d::date AND r.status = 'verified') AS checked_by_manager,
         (SELECT count(*)::int FROM temp_logs t WHERE (t.logged_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date = d::date) AS temp_readings,
         (SELECT count(*)::int FROM temp_logs t WHERE (t.logged_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date = d::date AND NOT t.in_range) AS temp_out_of_range,
         (SELECT count(*)::int FROM maintenance_logs m WHERE m.reported_at::date = d::date AND m.kind = 'breakdown') AS breakdowns,
         (SELECT count(*)::int FROM incidents i WHERE i.occurred_at::date = d::date) AS incidents
       FROM generate_series($1::date, $2::date, '1 day') d ORDER BY 1 DESC`,
      [from, to]
    );
    return {
      columns: [["day", "Date", "date"], ["checklists_done", "Checklists done", "num"], ["checked_by_manager", "Checked by manager", "num"], ["temp_readings", "Temperature readings", "num"],
        ["temp_out_of_range", "Out of range", "num"], ["breakdowns", "Breakdowns", "num"], ["incidents", "Incidents", "num"]],
      rows,
    };
  },
};
REPORTS.maintenance_costs = {
  title: "Equipment repairs and downtime",
  perm: "ops.manage",
  dated: true,
  async run({ from, to }) {
    const { rows } = await pool.query(
      `SELECT e.name, e.location, count(m.id)::int AS jobs, count(m.id) FILTER (WHERE m.kind = 'breakdown')::int AS breakdowns,
              coalesce(sum(m.downtime_hours), 0)::float AS downtime_hours, coalesce(sum(m.cost), 0)::float AS cost
       FROM equipment e JOIN maintenance_logs m ON m.equipment_id = e.id WHERE m.reported_at::date BETWEEN $1 AND $2
       GROUP BY e.id ORDER BY cost DESC`,
      [from, to]
    );
    return {
      columns: [["name", "Equipment"], ["location", "Location"], ["jobs", "Jobs", "num"], ["breakdowns", "Breakdowns", "num"], ["downtime_hours", "Downtime (hours)", "num"], ["cost", "Cost", "money"]],
      rows,
      totals: { cost: round2(rows.reduce((s, r) => s + r.cost, 0)), downtime_hours: round2(rows.reduce((s, r) => s + r.downtime_hours, 0)) },
    };
  },
};
REPORTS.training_matrix = {
  title: "Training records",
  perm: "hr.view",
  async run() {
    const { rows } = await pool.query(
      `SELECT e.full_name AS name, e.department, t.skill, t.completed_on, t.expires_on,
              CASE WHEN t.expires_on < current_date THEN 'Expired' WHEN t.expires_on < current_date + 30 THEN 'Expires soon' ELSE '' END AS flag
       FROM training_records t JOIN employees e ON e.id = t.employee_id WHERE e.status = 'active' ORDER BY e.full_name, t.skill`
    );
    return { columns: [["name", "Staff"], ["department", "Department"], ["skill", "Training"], ["completed_on", "Done", "date"], ["expires_on", "Expires", "date"], ["flag", ""]], rows };
  },
};

module.exports = router;
