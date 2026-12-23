// Cup supply: selling cups and lids to other shops. An order takes the cups off stock when it is
// delivered and is then owed by the shop. Payments clear a shop's oldest deliveries first, and
// also show in Cash flow as money in, so they are keyed in once.
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, idParam } = require("../lib/core");
const { moveStock } = require("../lib/stock");
const { todayMY, getAccount, checkDate, monthOf, simpleReport, monthName, utcDate } = require("../lib/cashBook");

const router = express.Router();
const orderNo = (id) => `CS-${String(id).padStart(4, "0")}`;
const addDays = (date, n) => {
  const d = utcDate(date);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------- reading ----------

// Shares each shop's payments over its deliveries, oldest first. Adds `left` (still to pay) to every
// delivered order, and `owed` and `late` to every shop.
function settle(shops, orders, payments) {
  const today = todayMY();
  for (const s of shops) {
    let pot = round2(payments.filter((p) => p.shop_id === s.id).reduce((t, p) => t + p.amount, 0));
    s.owed = 0;
    s.late = 0;
    const delivered = orders
      .filter((o) => o.shop_id === s.id && o.delivered_on)
      .sort((a, b) => a.delivered_on.localeCompare(b.delivered_on) || a.id - b.id);
    for (const o of delivered) {
      const paid = Math.min(pot, o.total);
      pot = round2(pot - paid);
      o.left = round2(o.total - paid);
      o.late = o.left > 0 && o.pay_by < today;
      s.owed = round2(s.owed + o.left);
      if (o.late) s.late = round2(s.late + o.left);
    }
  }
}

router.get("/supply", requirePerm("supply.view"), async (req, res) => {
  const [products, shops, prices, orders, lines, payments, accounts] = await Promise.all([
    pool.query(
      `SELECT p.item_id AS id, i.name, i.qty AS stock, i.avg_cost AS cost, p.price, p.active AND i.active AS active
       FROM supply_products p JOIN items i ON i.id = p.item_id ORDER BY i.name`
    ),
    pool.query("SELECT id, name, contact, address, terms_days FROM supply_shops ORDER BY lower(name)"),
    pool.query("SELECT shop_id, item_id, price FROM supply_shop_prices"),
    pool.query(
      `SELECT id, shop_id, order_date, due_date, delivered_on, pay_by, cancelled, total, note, document_id, created_by, delivered_by
       FROM supply_orders ORDER BY id DESC`
    ),
    pool.query("SELECT order_id, item_id, item_name, qty, price, unit_cost FROM supply_order_lines ORDER BY id"),
    pool.query(
      `SELECT p.id, p.shop_id, p.paid_on, p.amount, p.created_by, a.name AS account, COALESCE(e.document_id, p.document_id) AS document_id
       FROM supply_payments p LEFT JOIN cash_entries e ON e.id = p.cash_entry_id LEFT JOIN cash_accounts a ON a.id = e.account_id
       ORDER BY p.paid_on DESC, p.id DESC`
    ),
    pool.query("SELECT id, name, kind FROM cash_accounts WHERE active ORDER BY kind, id"),
  ]);
  const byOrder = new Map(orders.rows.map((o) => [o.id, Object.assign(o, { no: orderNo(o.id), lines: [] })]));
  for (const { order_id, ...l } of lines.rows) byOrder.get(order_id)?.lines.push(l);
  for (const s of shops.rows) s.prices = Object.fromEntries(prices.rows.filter((p) => p.shop_id === s.id).map((p) => [p.item_id, p.price]));
  if (can(req.user.role, "supply.pay")) settle(shops.rows, orders.rows, payments.rows);
  else payments.rows = accounts.rows = []; // what shops owe and paid is only for whoever takes the payments
  res.json({ today: todayMY(), products: products.rows, shops: shops.rows, orders: orders.rows, payments: payments.rows, accounts: accounts.rows });
});

// The signed delivery note.
router.get("/supply/orders/:id/photo", requirePerm("supply.view"), async (req, res) => {
  const { rows } = await pool.query(
    "SELECT d.filename, d.mime, d.data FROM supply_orders o JOIN documents d ON d.id = o.document_id AND d.cash WHERE o.id = $1",
    [idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "File not found");
  res.set("Content-Type", rows[0].mime);
  res.set("Content-Disposition", `inline; filename="${encodeURIComponent(rows[0].filename)}"`);
  res.send(rows[0].data);
});

// ---------- cups & prices ----------

router.put("/supply/products/:id", requirePerm("supply.prices"), async (req, res) => {
  const id = idParam(req.params.id);
  const price = parseNumber(req.body?.price, "price", { required: true });
  if (!(price > 0)) throw new HttpError(400, "The price must be above zero");
  await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT name FROM items WHERE id = $1 AND active", [id]);
    if (!rows.length) throw new HttpError(404, "Item not found");
    await db.query(
      `INSERT INTO supply_products (item_id, price) VALUES ($1, $2)
       ON CONFLICT (item_id) DO UPDATE SET price = EXCLUDED.price, active = true`,
      [id, price]
    );
    await audit(db, req.user, "supply.price", "item", id, { name: rows[0].name, price });
  });
  res.json({ ok: true });
});

router.delete("/supply/products/:id", requirePerm("supply.prices"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rowCount } = await pool.query("UPDATE supply_products SET active = false WHERE item_id = $1", [id]);
  if (!rowCount) throw new HttpError(404, "Not found");
  await audit(null, req.user, "supply.product.remove", "item", id);
  res.status(204).end();
});

// ---------- shops ----------

async function saveShop(req, id) {
  const b = req.body || {};
  const name = text(b.name);
  if (!name) throw new HttpError(400, "Type the shop's name");
  const terms = parseNumber(b.terms_days, "payment days", { decimals: 0 }) ?? 0;
  if (terms > 365) throw new HttpError(400, "Payment days must be 365 or less");
  const prices = Object.entries(b.prices || {})
    .filter(([, v]) => v !== "" && v != null)
    .map(([item, v]) => [idParam(item), parseNumber(v, "price", { required: true })]);
  return withTransaction(async (db) => {
    const { rows: same } = await db.query("SELECT 1 FROM supply_shops WHERE lower(name) = lower($1) AND id <> $2", [name, id || 0]);
    if (same.length) throw new HttpError(400, "There is already a shop with that name");
    const values = [name, textOrNull(b.contact), textOrNull(b.address), terms];
    const { rows } = id
      ? await db.query("UPDATE supply_shops SET name = $1, contact = $2, address = $3, terms_days = $4 WHERE id = $5 RETURNING id", [...values, id])
      : await db.query("INSERT INTO supply_shops (name, contact, address, terms_days, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [...values, req.user.username]);
    if (!rows.length) throw new HttpError(404, "Shop not found");
    await db.query("DELETE FROM supply_shop_prices WHERE shop_id = $1", [rows[0].id]);
    for (const [item, price] of prices) {
      const { rowCount } = await db.query(
        "INSERT INTO supply_shop_prices (shop_id, item_id, price) SELECT $1, item_id, $3 FROM supply_products WHERE item_id = $2",
        [rows[0].id, item, price]
      );
      if (!rowCount) throw new HttpError(400, "That item is not on the Cups & prices list");
    }
    await audit(db, req.user, id ? "supply.shop.update" : "supply.shop.create", "supply_shop", rows[0].id, { name, terms_days: terms, prices: Object.fromEntries(prices) });
    return rows[0];
  });
}
router.post("/supply/shops", requirePerm("supply.prices"), async (req, res) => res.status(201).json(await saveShop(req, null)));
router.put("/supply/shops/:id", requirePerm("supply.prices"), async (req, res) => res.json(await saveShop(req, idParam(req.params.id))));

router.delete("/supply/shops/:id", requirePerm("supply.prices"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const shop = await lockShop(db, id);
    const { rows } = await db.query("SELECT 1 FROM supply_orders WHERE shop_id = $1 UNION ALL SELECT 1 FROM supply_payments WHERE shop_id = $1 LIMIT 1", [id]);
    if (rows.length) throw new HttpError(400, "This shop has orders, so it can't be deleted");
    await db.query("DELETE FROM supply_shops WHERE id = $1", [id]);
    await audit(db, req.user, "supply.shop.delete", "supply_shop", id, { name: shop.name });
  });
  res.status(204).end();
});

// Locking the shop keeps its deliveries and payments from changing at the same moment.
async function lockShop(db, id) {
  const { rows } = await db.query("SELECT * FROM supply_shops WHERE id = $1 FOR UPDATE", [id]);
  if (!rows.length) throw new HttpError(404, "Shop not found");
  return rows[0];
}
async function owedBy(db, shopId) {
  const { rows } = await db.query(
    `SELECT COALESCE((SELECT sum(total) FROM supply_orders WHERE shop_id = $1 AND delivered_on IS NOT NULL), 0)
          - COALESCE((SELECT sum(amount) FROM supply_payments WHERE shop_id = $1), 0) AS owed`,
    [shopId]
  );
  return round2(rows[0].owed);
}

// ---------- orders ----------

async function lockOrder(db, id) {
  // The shop is locked first, always in the same order, so two people can't block each other.
  const { rows: found } = await db.query("SELECT shop_id FROM supply_orders WHERE id = $1", [id]);
  if (!found.length) throw new HttpError(404, "Order not found");
  const shop = await lockShop(db, found[0].shop_id);
  const { rows } = await db.query("SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE", [id]);
  if (rows[0].shop_id !== shop.id) throw new HttpError(409, "This order was just changed, please try again");
  const { rows: lines } = await db.query("SELECT * FROM supply_order_lines WHERE order_id = $1 ORDER BY item_id", [id]);
  return { order: rows[0], shop, lines };
}

async function saveOrder(req, id) {
  const b = req.body || {};
  const wanted = (Array.isArray(b.lines) ? b.lines : [])
    .map((l) => ({ item_id: Number(l.item_id), qty: parseNumber(l.qty, "quantity") ?? 0 }))
    .filter((l) => l.qty > 0);
  if (!wanted.length) throw new HttpError(400, "Type how many of at least one cup");
  if (wanted.some((l) => !Number.isInteger(l.item_id)) || new Set(wanted.map((l) => l.item_id)).size !== wanted.length) {
    throw new HttpError(400, "Each cup can be on the order once");
  }
  return withTransaction(async (db) => {
    const cur = id ? await lockOrder(db, id) : null;
    if (cur?.order.delivered_on) throw new HttpError(400, "This order is already delivered");
    if (cur?.order.cancelled) throw new HttpError(400, "This order is cancelled");
    const shop = await lockShop(db, Number(b.shop_id) || 0);
    const { rows: products } = await db.query(
      `SELECT i.id, i.name, p.active AND i.active AS active, COALESCE(sp.price, p.price) AS price
       FROM supply_products p JOIN items i ON i.id = p.item_id
       LEFT JOIN supply_shop_prices sp ON sp.item_id = p.item_id AND sp.shop_id = $1
       WHERE p.item_id = ANY($2)`,
      [shop.id, wanted.map((l) => l.item_id)]
    );
    const lines = wanted.map((l) => {
      const p = products.find((x) => x.id === l.item_id);
      // Changing an order keeps the prices it was made with, unless it moves to another shop.
      const old = cur?.order.shop_id === shop.id ? cur.lines.find((x) => x.item_id === l.item_id) : null;
      if (!p || (!p.active && !old)) throw new HttpError(400, "That item is not on the Cups & prices list");
      if (!old && p.price == null) throw new HttpError(400, `Set a selling price for ${p.name} in Cups & prices first`);
      return { ...l, name: p.name, price: old ? old.price : p.price };
    });
    const total = round2(lines.reduce((t, l) => t + round2(l.qty * l.price), 0));
    const due = parseDate(b.due_date, "delivery date") || todayMY();
    const { rows } = id
      ? await db.query("UPDATE supply_orders SET shop_id = $1, due_date = $2, total = $3, note = $4 WHERE id = $5 RETURNING id", [shop.id, due, total, textOrNull(b.note), id])
      : await db.query(
          "INSERT INTO supply_orders (shop_id, due_date, total, note, order_date, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
          [shop.id, due, total, textOrNull(b.note), todayMY(), req.user.username]
        );
    const orderId = rows[0].id;
    await db.query("DELETE FROM supply_order_lines WHERE order_id = $1", [orderId]);
    for (const l of lines) {
      await db.query("INSERT INTO supply_order_lines (order_id, item_id, item_name, qty, price) VALUES ($1,$2,$3,$4,$5)", [orderId, l.item_id, l.name, l.qty, l.price]);
    }
    await audit(db, req.user, id ? "supply.order.update" : "supply.order.create", "supply_order", orderId, { no: orderNo(orderId), shop: shop.name, total });
    return { id: orderId, no: orderNo(orderId), total };
  });
}
router.post("/supply/orders", requirePerm("supply.edit"), async (req, res) => res.status(201).json(await saveOrder(req, null)));
router.put("/supply/orders/:id", requirePerm("supply.edit"), async (req, res) => res.json(await saveOrder(req, idParam(req.params.id))));

router.post("/supply/orders/:id/cancel", requirePerm("supply.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const { order } = await lockOrder(db, id);
    if (order.delivered_on) throw new HttpError(400, "This order is delivered. Undo the delivery first.");
    await db.query("UPDATE supply_orders SET cancelled = true WHERE id = $1", [id]);
    await audit(db, req.user, "supply.order.cancel", "supply_order", id, { no: orderNo(id) });
  });
  res.json({ ok: true });
});

router.post("/supply/orders/:id/deliver", requirePerm("supply.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const date = parseDate(req.body?.delivered_on, "delivery date") || todayMY();
  if (date > todayMY()) throw new HttpError(400, "The date can't be in the future");
  await withTransaction(async (db) => {
    const { order, shop, lines } = await lockOrder(db, id);
    if (order.delivered_on) throw new HttpError(400, "This order is already delivered");
    if (order.cancelled) throw new HttpError(400, "This order is cancelled");
    for (const l of lines) {
      const { rows } = await db.query("SELECT avg_cost FROM items WHERE id = $1 FOR UPDATE", [l.item_id]);
      await moveStock(db, l.item_id, -l.qty, { reason: "supply", note: `${orderNo(id)} · ${shop.name}`, username: req.user.username, refType: "supply_order", refId: id });
      // A cost of 0 means nobody has filled it in, so the profit stays unknown instead of too high.
      await db.query("UPDATE supply_order_lines SET unit_cost = $1 WHERE id = $2", [rows[0].avg_cost > 0 ? rows[0].avg_cost : null, l.id]);
    }
    await db.query("UPDATE supply_orders SET delivered_on = $1, pay_by = $2, delivered_by = $3, document_id = $4 WHERE id = $5", [
      date, addDays(date, shop.terms_days), req.user.username, Number(req.body?.document_id) || null, id,
    ]);
    await audit(db, req.user, "supply.order.deliver", "supply_order", id, { no: orderNo(id), shop: shop.name, total: order.total, date });
  });
  res.json({ ok: true });
});

// For a delivery marked by mistake: the cups go back on stock and the order waits again.
router.post("/supply/orders/:id/undo-delivery", requirePerm("supply.prices"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const { order, shop, lines } = await lockOrder(db, id);
    if (!order.delivered_on) throw new HttpError(400, "This order is not delivered yet");
    if ((await owedBy(db, shop.id)) < order.total) throw new HttpError(400, "This shop has already paid for these cups. Delete the payment first.");
    for (const l of lines) {
      await moveStock(db, l.item_id, l.qty, { reason: "supply", note: `Undo delivery ${orderNo(id)}`, username: req.user.username, refType: "supply_order", refId: id });
    }
    await db.query("UPDATE supply_order_lines SET unit_cost = NULL WHERE order_id = $1", [id]);
    await db.query("UPDATE supply_orders SET delivered_on = NULL, pay_by = NULL, delivered_by = NULL, document_id = NULL WHERE id = $1", [id]);
    await audit(db, req.user, "supply.order.undo", "supply_order", id, { no: orderNo(id), shop: shop.name });
  });
  res.json({ ok: true });
});

// ---------- payments ----------

router.post("/supply/payments", requirePerm("supply.pay"), async (req, res) => {
  const b = req.body || {};
  const amount = parseNumber(b.amount, "amount", { required: true });
  if (!(amount > 0)) throw new HttpError(400, "Amount must be above zero");
  const date = parseDate(b.paid_on, "date") || todayMY();
  if (date > todayMY()) throw new HttpError(400, "The date can't be in the future");
  const docId = Number(b.document_id) || null;
  const id = await withTransaction(async (db) => {
    const shop = await lockShop(db, Number(b.shop_id) || 0);
    const owed = await owedBy(db, shop.id);
    if (amount > owed) throw new HttpError(400, owed > 0 ? `${shop.name} only owes RM ${owed.toFixed(2)}` : `${shop.name} doesn't owe anything`);
    // Until Cash flow is set up there is no account to put the money in.
    let entryId = null;
    const { rows: accounts } = await db.query("SELECT 1 FROM cash_accounts WHERE active LIMIT 1");
    if (accounts.length) {
      const acc = await getAccount(db, Number(b.account_id) || 0);
      if (!acc.active) throw new HttpError(400, "That account is switched off");
      checkDate(acc, date);
      const { rows } = await db.query(
        `INSERT INTO cash_entries (account_id, entry_date, direction, amount, category, description, document_id, created_by)
         VALUES ($1, $2, 'in', $3, 'Cup supply', $4, $5, $6) RETURNING id`,
        [acc.id, date, amount, shop.name, docId, req.user.username]
      );
      entryId = rows[0].id;
    }
    const { rows } = await db.query(
      "INSERT INTO supply_payments (shop_id, paid_on, amount, cash_entry_id, document_id, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [shop.id, date, amount, entryId, docId, req.user.username]
    );
    await audit(db, req.user, "supply.payment", "supply_shop", shop.id, { shop: shop.name, amount, date });
    return rows[0].id;
  });
  res.status(201).json({ id });
});

router.delete("/supply/payments/:id", requirePerm("supply.pay"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT p.*, e.verified_at FROM supply_payments p LEFT JOIN cash_entries e ON e.id = p.cash_entry_id WHERE p.id = $1 FOR UPDATE OF p`,
      [id]
    );
    const p = rows[0];
    if (!p) throw new HttpError(404, "Payment not found");
    if (p.verified_at) throw new HttpError(400, "This payment is already checked against the bank. Untick it in Cash flow first.");
    await db.query("DELETE FROM supply_payments WHERE id = $1", [id]);
    if (p.cash_entry_id) await db.query("DELETE FROM cash_entries WHERE id = $1", [p.cash_entry_id]);
    await audit(db, req.user, "supply.payment.delete", "supply_shop", p.shop_id, { amount: p.amount, date: p.paid_on });
  });
  res.status(204).end();
});

// ---------- monthly report (Excel) ----------

router.get("/supply/report.xlsx", requirePerm("supply.view"), async (req, res) => {
  const { month, from, to } = monthOf(req.query);
  const { rows } = await pool.query(
    `SELECT o.id, o.delivered_on, s.name AS shop, o.total,
            (SELECT string_agg(trim_scale(l.qty) || ' × ' || l.item_name, ', ' ORDER BY l.id) FROM supply_order_lines l WHERE l.order_id = o.id) AS cups
     FROM supply_orders o JOIN supply_shops s ON s.id = o.shop_id
     WHERE o.delivered_on BETWEEN $1 AND $2 ORDER BY o.delivered_on, o.id`,
    [from, to]
  );
  await simpleReport(res, {
    title: "Cup supply",
    period: monthName(month),
    file: `Cup supply ${month}.xlsx`,
    columns: [
      { label: "Delivered", width: 22, date: true },
      { label: "Order", width: 12 },
      { label: "Shop", width: 24 },
      { label: "Cups", width: 60 },
      { label: "Total (RM)", width: 16, money: true, align: "right" },
    ],
    rows: rows.map((r) => ({ values: [utcDate(r.delivered_on), orderNo(r.id), r.shop, r.cups, r.total] })),
    total: [`Total for ${monthName(month)}`, "", "", "", round2(rows.reduce((t, r) => t + r.total, 0))],
  });
});

module.exports = router;
