// End-to-end API tests. They need a throwaway Postgres database:
//   TEST_DATABASE_URL=postgresql://localhost/ccrow_test npm test
// WARNING: the tests wipe the whole public schema of that database.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  test("API tests (skipped: set TEST_DATABASE_URL)", { skip: true }, () => {});
  return;
}
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = "test-secret-at-least-16-chars";

const bcrypt = require("bcryptjs");
const { pool, migrate } = require("../db");
const app = require("../server");

let server, base, adminToken, staffToken;

async function call(method, p, { token, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data };
}

async function setRole(username, role) {
  const u = (await call("GET", "/users", { token: adminToken })).data.find((x) => x.username === username);
  assert.equal((await call("PUT", `/users/${u.id}`, { token: adminToken, body: { role } })).status, 200);
}

before(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  // Stand-ins for Supabase's public API roles, so the lock-down can be checked.
  await pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  END $$`);
  await pool.query("GRANT USAGE ON SCHEMA public TO anon, authenticated; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated");
  // Build the database the way the live one was built (old schema + seed), then upgrade it.
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "seed-items.sql"), "utf8"));
  await migrate({ log: () => {} });
  await pool.query("INSERT INTO users (username, password_hash, role) VALUES ('boss', $1, 'admin')", [
    await bcrypt.hash("secret1", 4),
  ]);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server?.close();
  await pool.end();
});

test("health check reports the database", async () => {
  const r = await call("GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.data.database, "ok");
});

test("login rejects bad passwords and protects the API", async () => {
  assert.equal((await call("POST", "/auth/login", { body: { username: "boss", password: "nope" } })).status, 401);
  assert.equal((await call("GET", "/items")).status, 401);
  const r = await call("POST", "/auth/login", { body: { username: "BOSS", password: "secret1" } });
  assert.equal(r.status, 200);
  adminToken = r.data.token;
});

test("seed data loads and summary counts it", async () => {
  const items = await call("GET", "/items", { token: adminToken });
  assert.equal(items.data.length, 50);
  const s = (await call("GET", "/summary", { token: adminToken })).data;
  assert.equal(s.total, 50);
  assert.equal(s.out_of_stock, 4);
});

test("admin creates logins; a supervisor can move stock but not archive items, staff can't open stock", async () => {
  const u = await call("POST", "/users", { token: adminToken, body: { username: "anna", password: "pass1234", role: "supervisor" } });
  assert.equal(u.status, 201);
  staffToken = (await call("POST", "/auth/login", { body: { username: "anna", password: "pass1234" } })).data.token;

  const item = (await call("GET", "/items", { token: staffToken })).data.find((i) => i.name === "Sticky Rice");
  const r = await call("POST", `/items/${item.id}/adjust`, { token: staffToken, body: { change: -2, note: "used" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.qty, 5);

  const tooMuch = await call("POST", `/items/${item.id}/adjust`, { token: staffToken, body: { change: -99 } });
  assert.equal(tooMuch.status, 400);

  assert.equal((await call("DELETE", `/items/${item.id}`, { token: staffToken })).status, 403);

  const hist = (await call("GET", "/movements", { token: adminToken })).data;
  assert.equal(hist[0].change, -2);
  assert.equal(hist[0].username, "anna");

  // From here on anna is plain staff: no stock at all.
  await setRole("anna", "staff");
  for (const p of ["/items", "/summary", "/movements", "/export", "/suppliers"]) assert.equal((await call("GET", p, { token: staffToken })).status, 403, p);
  assert.equal((await call("POST", `/items/${item.id}/adjust`, { token: staffToken, body: { change: -1 } })).status, 403);
});

test("item create, duplicate, edit, archive", async () => {
  const c = await call("POST", "/items", {
    token: adminToken,
    body: { cat: "Powder", name: "Cocoa Powder", qty: 3, min: 2, exp: "2027-01-31" },
  });
  assert.equal(c.status, 201);
  assert.equal(c.data.exp, "2027-01-31");
  const dup = await call("POST", "/items", { token: adminToken, body: { cat: "powder", name: "cocoa powder" } });
  assert.equal(dup.status, 409);
  const bad = await call("POST", "/items", { token: adminToken, body: { name: "Y", exp: "31/01/2027" } });
  assert.equal(bad.status, 400);
  const e = await call("PUT", `/items/${c.data.id}`, { token: adminToken, body: { qty: 10, exp: null } });
  assert.equal(e.data.qty, 10);
  assert.equal(e.data.exp, null);
  assert.equal((await call("DELETE", `/items/${c.data.id}`, { token: adminToken })).status, 204);
  const active = (await call("GET", "/items", { token: adminToken })).data;
  assert.ok(!active.some((i) => i.id === c.data.id), "archived item is hidden");
  const archived = (await call("GET", "/items?archived=1", { token: adminToken })).data;
  assert.ok(archived.some((i) => i.id === c.data.id), "archived item is listed under archived");
  assert.equal((await call("POST", `/items/${c.data.id}/restore`, { token: adminToken })).status, 200);
  assert.equal((await call("DELETE", `/items/${c.data.id}`, { token: adminToken })).status, 204);
  assert.equal((await call("GET", "/items/abc/adjust", { token: adminToken })).status, 404);
});

test("export then import round-trips and updates existing items", async () => {
  const exp = (await call("GET", "/export", { token: adminToken })).data;
  exp.items[0].qty = 999;
  exp.items.push({ cat: "Others", name: "New Thing", qty: 1 });
  const r = await call("POST", "/import", { token: adminToken, body: exp });
  assert.deepEqual(r.data, { created: 1, updated: 50 });
  const items = (await call("GET", "/items", { token: adminToken })).data;
  assert.equal(items.length, 51);
  const hist = (await call("GET", "/movements?limit=5", { token: adminToken })).data;
  assert.ok(hist.some((m) => m.note === "Backup import"), "import quantity changes are logged");
});

test("users cannot delete themselves", async () => {
  const me = (await call("GET", "/auth/me", { token: adminToken })).data.user;
  assert.equal((await call("DELETE", `/users/${me.id}`, { token: adminToken })).status, 400);
});

// ---------- stage 1: roles, suppliers, costing, counts, invoices, payments, reports ----------

async function login(username, password) {
  return (await call("POST", "/auth/login", { body: { username, password } })).data.token;
}

let kitchenToken, storeToken, financeToken, supplierId, butterId;

test("roles: only the four roles exist and permissions are enforced", async () => {
  for (const [u, role] of [["kit", "supervisor"], ["store", "manager"], ["fin", "admin"]]) {
    assert.equal((await call("POST", "/users", { token: adminToken, body: { username: u, password: "pass1234", role } })).status, 201);
  }
  assert.deepEqual(Object.keys((await call("GET", "/meta/roles", { token: adminToken })).data), ["admin", "manager", "supervisor", "staff"]);
  kitchenToken = await login("kit", "pass1234");
  storeToken = await login("store", "pass1234");
  financeToken = await login("fin", "pass1234");
  const me = (await call("GET", "/auth/me", { token: kitchenToken })).data.user;
  assert.equal(me.role, "supervisor");
  assert.ok(me.permissions.includes("stock.move"));
  assert.ok(!me.permissions.includes("costs.view"));
  assert.equal((await call("GET", "/dashboard", { token: kitchenToken })).status, 403);
  assert.equal((await call("GET", "/audit", { token: kitchenToken })).status, 403);
  const items = (await call("GET", "/items", { token: kitchenToken })).data;
  assert.equal(items[0].avg_cost, undefined, "supervisors do not see costs");
});

test("suppliers: create, bank details only for the owner", async () => {
  const r = await call("POST", "/suppliers", {
    token: financeToken,
    body: { name: "Bangkok Foods Sdn Bhd", payment_terms_days: 30, bank_details: "Maybank 123" },
  });
  assert.equal(r.status, 201);
  supplierId = r.data.id;
  assert.equal(r.data.bank_details, "Maybank 123");
  const asStore = (await call("GET", `/suppliers/${supplierId}`, { token: storeToken })).data;
  assert.equal(asStore.bank_details, undefined);
  assert.equal((await call("POST", "/suppliers", { token: adminToken, body: { name: "bangkok foods sdn bhd" } })).status, 409);
});

test("costing: weighted average cost on stock in, waste is valued", async () => {
  const c = await call("POST", "/items", {
    token: storeToken,
    body: { cat: "Dairies", name: "Butter", unit: "block", qty: 10, min: 2, avg_cost: 5, supplier_id: supplierId, units_per_purchase: 20 },
  });
  assert.equal(c.status, 201);
  butterId = c.data.id;
  assert.equal(c.data.qty, 10);
  const r = await call("POST", `/items/${butterId}/adjust`, { token: storeToken, body: { change: 10, reason: "in", unit_cost: 7 } });
  assert.equal(r.data.avg_cost, 6);
  assert.equal(r.data.last_cost, 7);
  const w = await call("POST", `/items/${butterId}/adjust`, { token: kitchenToken, body: { change: -2, reason: "spoilage", note: "left out" } });
  assert.equal(w.status, 200);
  const bad = await call("POST", `/items/${butterId}/adjust`, { token: kitchenToken, body: { change: 2, reason: "spoilage" } });
  assert.equal(bad.status, 400);
  const hist = (await call("GET", `/movements?item_id=${butterId}`, { token: adminToken })).data;
  assert.equal(hist[0].reason, "spoilage");
  assert.equal(hist[0].value, -12);
});

test("stock count: blind count, submit, approve posts the variance", async () => {
  const c = await call("POST", "/counts", { token: kitchenToken, body: { category: "Dairies", blind: true } });
  assert.equal(c.status, 201);
  let sheet = (await call("GET", `/counts/${c.data.id}`, { token: kitchenToken })).data;
  assert.equal(sheet.hide_expected, true);
  assert.equal(sheet.lines[0].expected, undefined, "blind count hides expected qty");
  assert.equal((await call("POST", `/counts/${c.data.id}/submit`, { token: kitchenToken })).status, 400, "all lines must be counted");
  const lines = sheet.lines.map((l) => ({ id: l.id, counted: l.item_id === butterId ? 15 : 0, reason: l.item_id === butterId ? "found short" : "" }));
  const all = (await call("GET", "/items", { token: adminToken })).data.filter((i) => i.cat === "Dairies");
  for (const ln of lines) {
    const line = sheet.lines.find((x) => x.id === ln.id);
    if (line.item_id !== butterId) ln.counted = all.find((i) => i.id === line.item_id).qty;
  }
  await call("PUT", `/counts/${c.data.id}`, { token: kitchenToken, body: { lines } });
  assert.equal((await call("POST", `/counts/${c.data.id}/submit`, { token: kitchenToken })).status, 200);
  assert.equal((await call("POST", `/counts/${c.data.id}/approve`, { token: kitchenToken })).status, 403, "supervisor cannot approve");
  sheet = (await call("GET", `/counts/${c.data.id}`, { token: adminToken })).data;
  const butterLine = sheet.lines.find((l) => l.item_id === butterId);
  assert.equal(butterLine.variance, -3);
  assert.equal(butterLine.variance_value, -18);
  const ap = await call("POST", `/counts/${c.data.id}/approve`, { token: adminToken });
  assert.equal(ap.status, 200);
  assert.equal(ap.data.adjusted, 1);
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 15);
});

let invoiceId;

test("invoice: upload, review, duplicate check, approve posts stock and cost", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b40000000049454e44ae426082", "hex");
  const up = await fetch(base + "/documents", {
    method: "POST",
    headers: { Authorization: `Bearer ${storeToken}`, "Content-Type": "image/png", "X-Filename": "inv%201.png" },
    body: png,
  });
  assert.equal(up.status, 201);
  const doc = await up.json();
  assert.equal(doc.filename, "inv 1.png");
  const bad = await fetch(base + "/documents", { method: "POST", headers: { Authorization: `Bearer ${storeToken}`, "Content-Type": "text/plain" }, body: "hi" });
  assert.equal(bad.status, 400);

  const match = await call("POST", "/invoices/match-lines", { token: storeToken, body: { supplier_id: supplierId, descriptions: ["BUTTER UNSALTED 250G", "Delivery charge"] } });
  assert.equal(match.data[0].item_id, butterId);
  assert.equal(match.data[1], null);

  const create = await call("POST", "/invoices", {
    token: storeToken,
    body: {
      kind: "invoice", supplier_id: supplierId, invoice_no: "INV-1001", invoice_date: "2026-12-01", category: "Ingredients",
      subtotal: 170, tax: 0, total: 170, receive_stock: true, document_ids: [doc.id], ocr_confidence: 82.5,
      lines: [
        { description: "Butter unsalted 250g", item_id: butterId, qty: 1, unit: "ctn", unit_price: 160 },
        { description: "Delivery charge", qty: 1, unit_price: 10 },
      ],
    },
  });
  assert.equal(create.status, 201);
  invoiceId = create.data.id;
  assert.equal(create.data.status, "review");
  assert.equal(create.data.due_date, "2026-12-31", "due date comes from supplier terms");
  assert.equal(create.data.lines[0].effective_stock_qty, 20, "1 carton = 20 blocks");
  assert.equal(create.data.lines[0].cost_per_stock_unit, 8);
  assert.ok(create.data.lines[0].price_flag, "price rise vs last cost is flagged");
  assert.equal(create.data.documents.length, 1);

  // A second copy of the same invoice is caught.
  const dup = await call("POST", "/invoices", { token: storeToken, body: { supplier_id: supplierId, invoice_no: "inv-1001 ", invoice_date: "2026-12-01", total: 170 } });
  assert.equal(dup.data.duplicates[0].id, invoiceId);

  assert.equal((await call("POST", `/invoices/${invoiceId}/approve`, { token: kitchenToken })).status, 403);
  assert.equal((await call("POST", `/invoices/${invoiceId}/submit`, { token: storeToken })).data.status, "pending_approval");
  const blocked = await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken });
  assert.equal(blocked.status, 409, "possible duplicate blocks approval");
  assert.equal((await call("POST", `/invoices/${dup.data.id}/reject`, { token: financeToken, body: { reason: "duplicate" } })).status, 200);
  const ok = await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, "posted");
  assert.equal(ok.data.payment_status, "unpaid");
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 35);
  assert.equal(butter.last_cost, 8);
  assert.equal(butter.avg_cost, 7.1429);
  assert.equal((await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken })).status, 400, "cannot post twice");
  const locked = await call("PUT", `/invoices/${invoiceId}`, { token: financeToken, body: { lines: [] } });
  assert.equal(locked.status, 400);
});

test("payments: partial, overpay blocked, void needs payments removed and reverses stock", async () => {
  assert.equal((await call("POST", `/invoices/${invoiceId}/payments`, { token: storeToken, body: { amount: 10 } })).status, 403);
  const p1 = await call("POST", `/invoices/${invoiceId}/payments`, { token: financeToken, body: { amount: 100, method: "bank_transfer", paid_on: "2026-12-02" } });
  assert.equal(p1.status, 201);
  assert.equal(p1.data.payment_status, "partial");
  assert.equal(p1.data.balance, 70);
  assert.equal((await call("POST", `/invoices/${invoiceId}/payments`, { token: financeToken, body: { amount: 71 } })).status, 400);
  const dash = (await call("GET", "/dashboard", { token: financeToken })).data;
  assert.equal(dash.unpaid_total, 70);
  assert.equal(dash.overdue_count, 0);

  assert.equal((await call("POST", `/invoices/${invoiceId}/void`, { token: financeToken, body: { reason: "wrong" } })).status, 400);
  await call("DELETE", `/payments/${p1.data.payments[0].id}`, { token: financeToken });
  const v = await call("POST", `/invoices/${invoiceId}/void`, { token: financeToken, body: { reason: "entered twice" } });
  assert.equal(v.status, 200);
  assert.equal(v.data.status, "void");
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 15, "void reverses the stock receipt");
});

test("receipt kind is marked paid on approval", async () => {
  const r = await call("POST", "/invoices", {
    token: financeToken,
    body: { kind: "receipt", supplier_name: "Pasar", invoice_date: "2026-12-03", total: 25.5, category: "Ingredients", paid_method: "cash" },
  });
  const a = await call("POST", `/invoices/${r.data.id}/approve`, { token: financeToken });
  assert.equal(a.status, 200);
  assert.equal(a.data.payment_status, "paid");
  assert.equal(a.data.payments[0].method, "cash");
});

test("reports all run and respect permissions", async () => {
  const list = (await call("GET", "/reports", { token: adminToken })).data;
  assert.ok(list.length >= 14);
  for (const r of list) {
    const res = await call("GET", `/reports/${r.key}?from=2026-01-01&to=2026-12-31`, { token: adminToken });
    assert.equal(res.status, 200, r.key);
    assert.ok(Array.isArray(res.data.rows), r.key);
  }
  const exp = (await call("GET", "/reports/expenses_by_category?from=2026-12-01&to=2026-12-31", { token: adminToken })).data;
  assert.equal(exp.totals.total, 25.5);
  assert.equal((await call("GET", "/reports/stock_on_hand", { token: kitchenToken })).status, 403);
  const kitchenList = (await call("GET", "/reports", { token: kitchenToken })).data;
  assert.equal(kitchenList.length, 0);
});

test("stock on hand and valuation can be shown as of a past date", async () => {
  const item = (await call("POST", "/items", { token: adminToken, body: { cat: "AsOfCat", name: "As-of sugar", unit: "kg", qty: 10, avg_cost: 2 } })).data;
  await call("POST", `/items/${item.id}/adjust`, { token: adminToken, body: { change: 10, reason: "in", unit_cost: 4 } });
  await call("POST", `/items/${item.id}/adjust`, { token: adminToken, body: { change: -5, reason: "out" } });
  // Spread the history over November (Malaysia time).
  await pool.query("UPDATE items SET created_at = '2026-11-01T10:00:00+08' WHERE id = $1", [item.id]);
  const { rows: moves } = await pool.query("SELECT id FROM stock_movements WHERE item_id = $1 ORDER BY id", [item.id]);
  for (const [m, at] of moves.map((m, i) => [m.id, ["2026-11-01T10:00:00+08", "2026-11-10T23:30:00+08", "2026-11-20T09:00:00+08"][i]])) {
    await pool.query("UPDATE stock_movements SET created_at = $1 WHERE id = $2", [at, m]);
  }
  // A later manual cost change must not change the past.
  await call("PUT", `/items/${item.id}`, { token: adminToken, body: { avg_cost: 9 } });

  const mine = async (date) => {
    const r = await call("GET", `/reports/stock_on_hand?date=${date}`, { token: adminToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.date, date);
    return r.data.rows.find((x) => x.name === "As-of sugar");
  };
  assert.equal(await mine("2026-10-31"), undefined, "not created yet");
  assert.deepEqual(await mine("2026-11-05").then((r) => [r.qty, r.avg_cost, r.value]), [10, 2, 20]);
  assert.deepEqual(await mine("2026-11-10").then((r) => [r.qty, r.avg_cost, r.value]), [20, 3, 60], "end of day includes 11:30pm");
  assert.deepEqual(await mine("2026-11-25").then((r) => [r.qty, r.avg_cost, r.value]), [15, 3, 45]);

  // Older history without the saved cost is worked out from unit costs.
  await pool.query("UPDATE stock_movements SET avg_cost_before = NULL WHERE item_id = $1", [item.id]);
  assert.deepEqual(await mine("2026-11-05").then((r) => [r.qty, r.avg_cost]), [10, 2]);
  assert.deepEqual(await mine("2026-11-15").then((r) => [r.qty, r.avg_cost]), [20, 3]);

  const cat = (await call("GET", "/reports/valuation_by_category?date=2026-11-15", { token: adminToken })).data;
  assert.equal(cat.rows.find((r) => r.cat === "AsOfCat").value, 60);
  // No date or a future date means today.
  const now = (await call("GET", "/reports/stock_on_hand?date=2999-01-01", { token: adminToken })).data;
  assert.equal(now.rows.find((x) => x.name === "As-of sugar").value, 135);
  assert.ok((await call("GET", "/reports", { token: adminToken })).data.find((r) => r.key === "stock_on_hand").asOf);
});

test("audit log records sensitive actions; switched-off users are locked out", async () => {
  const log = (await call("GET", "/audit?limit=500", { token: adminToken })).data;
  const actions = new Set(log.map((l) => l.action));
  for (const a of ["login", "invoice.approve", "invoice.void", "payment.create", "payment.delete", "count.approve", "supplier.create", "user.create"]) {
    assert.ok(actions.has(a), a);
  }
  const users = (await call("GET", "/users", { token: adminToken })).data;
  const kit = users.find((u) => u.username === "kit");
  await call("PUT", `/users/${kit.id}`, { token: adminToken, body: { active: false } });
  assert.equal((await call("GET", "/items", { token: kitchenToken })).status, 401);
  assert.equal((await call("POST", "/auth/login", { body: { username: "kit", password: "pass1234" } })).status, 401);
  const settings = await call("PUT", "/settings", { token: adminToken, body: { company_name: "Cheevit Cheeva Test" } });
  assert.equal(settings.data.company_name, "Cheevit Cheeva Test");
  assert.equal((await call("PUT", "/settings", { token: staffToken, body: { company_name: "x" } })).status, 403);
});

// ---------- stage 2: purchasing ----------

let creamId, poId;
const managerLogin = async () => {
  await call("POST", "/users", { token: adminToken, body: { username: "mgr", password: "pass1234", role: "manager" } });
  return login("mgr", "pass1234");
};

test("reorder suggestions turn into a draft PO per supplier", async () => {
  const c = await call("POST", "/items", {
    token: storeToken,
    body: { cat: "Dairies", name: "Whipping Cream", unit: "litre", qty: 2, min: 10, avg_cost: 18, supplier_id: supplierId, purchase_unit: "carton", units_per_purchase: 12, lead_time_days: 2 },
  });
  creamId = c.data.id;
  const sug = (await call("GET", "/reorder", { token: storeToken })).data;
  const cream = sug.find((s) => s.item_id === creamId);
  assert.ok(cream, "low item is suggested");
  assert.equal(cream.on_order, 0);
  assert.equal(cream.suggested_purchase_qty, 2, "18 litres needed = 2 cartons of 12");
  const r = await call("POST", "/reorder/create-pos", { token: storeToken, body: { lines: [{ item_id: creamId, qty: 3 }] } });
  assert.equal(r.status, 201);
  assert.equal(r.data.created.length, 1);
  poId = r.data.created[0].id;
  const po = (await call("GET", `/purchase-orders/${poId}`, { token: storeToken })).data;
  assert.equal(po.status, "draft");
  assert.match(po.po_no, /^PO-\d{6}-\d{5}$/);
  assert.equal(po.lines[0].unit, "carton");
  assert.equal(po.lines[0].unit_price, 216, "12 litres x RM 18");
  assert.equal(po.total, 648);
  const again = (await call("GET", "/reorder", { token: storeToken })).data.find((s) => s.item_id === creamId);
  assert.ok(!again, "items already on order are not suggested again");
});

test("PO approval: a manager's order is approved straight away; supervisors have no purchasing", async () => {
  assert.equal((await call("POST", `/purchase-orders/${poId}/submit`, { token: staffToken })).status, 403);
  await managerLogin();
  assert.equal((await call("POST", `/purchase-orders/${poId}/submit`, { token: storeToken })).data.status, "approved");
  assert.equal((await call("POST", `/purchase-orders/${poId}/sent`, { token: storeToken })).data.status, "sent");
  assert.equal((await call("PUT", `/purchase-orders/${poId}`, { token: storeToken, body: { lines: [] } })).status, 400, "approved orders are locked");

  const small = await call("POST", "/purchase-orders", { token: storeToken, body: { supplier_id: supplierId, lines: [{ item_id: butterId, qty: 1, unit_price: 100 }] } });
  assert.equal(small.status, 201);
  assert.equal((await call("POST", `/purchase-orders/${small.data.id}/submit`, { token: storeToken })).data.status, "approved");
  const cancel = await call("POST", `/purchase-orders/${small.data.id}/cancel`, { token: storeToken, body: { reason: "not needed" } });
  assert.equal(cancel.data.status, "cancelled");
});

test("deliveries: partial receipt posts stock, then the rest completes the order", async () => {
  const po = (await call("GET", `/purchase-orders/${poId}`, { token: storeToken })).data;
  const line = po.lines[0];
  const noReason = await call("POST", "/goods-receipts", { token: storeToken, body: { po_id: poId, lines: [{ po_line_id: line.id, received_qty: 2, rejected_qty: 1 }] } });
  assert.equal(noReason.status, 400, "rejected goods need a reason");
  const g1 = await call("POST", "/goods-receipts", {
    token: storeToken,
    body: { po_id: poId, delivery_ref: "DO-77", lines: [{ po_line_id: line.id, received_qty: 2, rejected_qty: 1, reject_reason: "dented", exp: "2027-01-15", batch: "B9" }] },
  });
  assert.equal(g1.status, 201);
  assert.equal(g1.data.status, "posted");
  assert.match(g1.data.grn_no, /^GRN-\d{5}$/);
  let cream = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === creamId);
  assert.equal(cream.qty, 26, "2 + 2 cartons x 12");
  assert.equal(cream.exp, "2027-01-15");
  assert.equal((await call("GET", `/purchase-orders/${poId}`, { token: storeToken })).data.status, "partial");

  // Only managers receive deliveries, so one that is more than ordered needs no second approval.
  const g2 = await call("POST", "/goods-receipts", { token: storeToken, body: { po_id: poId, lines: [{ po_line_id: line.id, received_qty: 2 }] } });
  assert.equal(g2.data.status, "posted");
  assert.equal((await call("GET", `/purchase-orders/${poId}`, { token: storeToken })).data.status, "completed");
  assert.equal((await call("POST", "/goods-receipts", { token: staffToken, body: { po_id: poId, lines: [] } })).status, 403);
});

test("invoice for a received PO is matched and does not add stock twice", async () => {
  const po = (await call("GET", `/purchase-orders/${poId}`, { token: storeToken })).data;
  const before = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === creamId).qty;
  const inv = await call("POST", "/invoices", {
    token: storeToken,
    body: {
      supplier_name: "whatever", po_ref: po.po_no.toLowerCase(), invoice_no: "BF-900", invoice_date: "2026-12-04", total: 900, receive_stock: true,
      lines: [{ description: "Whipping cream ctn", item_id: creamId, qty: 4, unit_price: 225 }],
    },
  });
  assert.equal(inv.data.po_id, poId, "PO linked from its number");
  assert.equal(inv.data.supplier_id, supplierId, "supplier taken from the PO");
  assert.equal(inv.data.stock_already_received, true);
  assert.equal(inv.data.matching.lines[0].received, 48);
  assert.ok(inv.data.checks.some((c) => c.includes("differs from the order")));
  assert.ok(inv.data.checks.some((c) => c.includes("won't add it again")));
  const ok = await call("POST", `/invoices/${inv.data.id}/approve`, { token: financeToken });
  assert.equal(ok.status, 200);
  const after = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === creamId).qty;
  assert.equal(after, before);
});

test("supplier scorecard and purchasing reports", async () => {
  const sc = (await call("GET", `/suppliers/${supplierId}/scorecard`, { token: storeToken })).data;
  assert.equal(sc.orders, 1);
  assert.equal(sc.complete_pct, 100);
  assert.ok(sc.rejected_pct > 0);
  assert.ok(sc.score > 0 && sc.score <= 100);
  for (const key of ["open_orders", "deliveries", "supplier_performance", "price_history"]) {
    const r = await call("GET", `/reports/${key}?from=2026-01-01&to=2027-12-31`, { token: adminToken });
    assert.equal(r.status, 200, key);
  }
  const d = (await call("GET", "/dashboard", { token: adminToken })).data;
  assert.equal(d.deliveries_to_approve, 0);
});

test("menu, versioned recipes, costing and prep batches", async () => {
  const mk = async (name, unit, cost, qty) =>
    (await call("POST", "/items", { token: adminToken, body: { name, unit, cat: "Test recipes", avg_cost: cost, qty } })).data;
  const sugar = await mk("Recipe sugar", "g", 0.01, 5000);
  const pandan = await mk("Recipe pandan", "g", 0.05, 1000);
  const milk = await mk("Recipe milk", "ml", 0.006, 10000);

  // Prep item: pandan syrup, 1 batch = 1000 ml from 500 g sugar + 100 g pandan (10% trimmed away).
  const syrup = (await call("POST", "/items", { token: adminToken, body: { name: "Pandan syrup", unit: "ml", cat: "Prep", item_type: "prep" } })).data;
  assert.equal(syrup.item_type, "prep");
  const pr = await call("POST", `/recipes/prep/${syrup.id}`, {
    token: adminToken, body: { yield_qty: 1000, lines: [{ item_id: sugar.id, qty: 500 }, { item_id: pandan.id, qty: 90, waste_pct: 10 }] },
  });
  assert.equal(pr.status, 201);
  const self = await call("POST", `/recipes/prep/${syrup.id}`, { token: adminToken, body: { lines: [{ item_id: syrup.id, qty: 1 }] } });
  assert.equal(self.status, 400);

  const made = await call("POST", `/prep/${syrup.id}/produce`, { token: adminToken, body: { batches: 2 } });
  assert.equal(made.status, 200);
  assert.equal(made.data.qty, 2000);
  assert.ok(Math.abs(made.data.avg_cost - 0.01) < 1e-6, `(500*0.01 + 100*0.05) / 1000, got ${made.data.avg_cost}`);
  const items = (await call("GET", "/items", { token: adminToken })).data;
  assert.equal(items.find((i) => i.id === sugar.id).qty, 4000);
  assert.equal(items.find((i) => i.id === pandan.id).qty, 800);
  const tooMuch = await call("POST", `/prep/${syrup.id}/produce`, { token: adminToken, body: { batches: 100 } });
  assert.equal(tooMuch.status, 400);

  // Menu item using the prep item.
  const cat = (await call("POST", "/menu/categories", { token: adminToken, body: { name: "Drinks" } })).data;
  const dup = await call("POST", "/menu/categories", { token: adminToken, body: { name: "drinks" } });
  assert.equal(dup.status, 409);
  const latte = (await call("POST", "/menu/items", { token: adminToken, body: { name: "Pandan latte", price: 3, category_id: cat.id } })).data;
  await call("POST", `/recipes/menu/${latte.id}`, { token: adminToken, body: { lines: [{ item_id: milk.id, qty: 200 }, { item_id: syrup.id, qty: 30 }] } });
  let menu = (await call("GET", "/menu", { token: adminToken })).data;
  let row = menu.items.find((m) => m.id === latte.id);
  assert.equal(row.cost, 1.5, "200*0.006 + 30*0.01");
  assert.equal(row.cost_pct, 50);
  assert.equal(row.margin, 1.5);
  assert.equal(row.recommended_price, 5, "at the default 30% target");
  assert.equal(row.over_target, true);

  // New version replaces the old one; history kept.
  await call("POST", `/recipes/menu/${latte.id}`, { token: adminToken, body: { lines: [{ item_id: milk.id, qty: 100 }] } });
  const rec = (await call("GET", `/recipes/menu/${latte.id}`, { token: adminToken })).data;
  assert.equal(rec.current.version, 2);
  assert.equal(rec.versions.length, 2);
  menu = (await call("GET", "/menu", { token: adminToken })).data;
  row = menu.items.find((m) => m.id === latte.id);
  assert.equal(row.cost, 0.6);
  assert.equal(row.over_target, false);

  const used = (await call("GET", `/items/${syrup.id}/used-in`, { token: adminToken })).data;
  assert.equal(used.length, 1, "listed once, even with two recipe versions");

  // Staff can't see menu costs or edit recipes.
  const staffMenu = await call("GET", "/menu", { token: staffToken });
  if (staffMenu.status === 200) assert.equal(staffMenu.data.items[0].cost, undefined);
  const staffEdit = await call("POST", `/recipes/menu/${latte.id}`, { token: staffToken, body: { lines: [{ item_id: milk.id, qty: 1 }] } });
  assert.equal(staffEdit.status, 403);

  const report = await call("GET", "/reports/menu_costing", { token: adminToken });
  assert.equal(report.status, 200);
});

test("recipes from the stock list: pack sizes, missing prices and the cost record", async () => {
  const post = async (p, body) => call("POST", p, { token: adminToken, body });
  const get = async (p) => (await call("GET", p, { token: adminToken })).data;
  const tea = (await post("/items", { name: "Costed tea mix 1kg", unit: "pack", cat: "Test costing", qty: 5 })).data;
  const cup = (await post("/items", { name: "Costed cup", unit: "pcs", cat: "Test costing", qty: 100, avg_cost: 0.2 })).data;
  const drink = (await post("/menu/items", { name: "Costed thai tea", price: 10 })).data;
  const lines = [{ item_id: tea.id, qty: 25, in_recipe_unit: true }, { item_id: cup.id, qty: 1 }];

  // Grams need a pack size first.
  assert.equal((await post(`/recipes/menu/${drink.id}`, { lines })).status, 400);
  const put = (items, token = adminToken) => call("PUT", "/recipes/ingredients", { token, body: { items } });
  assert.equal((await put([{ id: tea.id, recipe_per_unit: 1000, recipe_unit: "g" }])).data.updated, 1);
  assert.equal((await post(`/recipes/menu/${drink.id}`, { lines })).status, 201);

  // The tea has no price: no cost is shown or recorded, and the missing item is named.
  let row = (await get("/menu")).items.find((m) => m.id === drink.id);
  assert.equal(row.cost, null);
  assert.deepEqual(row.missing_prices, ["Costed tea mix 1kg"]);
  assert.equal((await get(`/recipes/menu/${drink.id}`)).costs.length, 0);

  // RM 40 for 1000 g: 25 g = RM 1.00, plus the cup.
  await put([{ id: tea.id, price: 40 }]);
  row = (await get("/menu")).items.find((m) => m.id === drink.id);
  assert.equal(row.cost, 1.2);
  assert.equal(row.cost_pct, 12);
  let rec = await get(`/recipes/menu/${drink.id}`);
  assert.deepEqual(rec.costs.map((c) => c.cost), [1.2]);
  assert.equal(rec.current.lines[0].unit, "g");

  // Saving the same price again records nothing; a delivery at a new price does.
  await put([{ id: tea.id, price: 40 }]);
  assert.equal((await post(`/items/${tea.id}/adjust`, { change: 5, reason: "in", unit_cost: 80 })).status, 200);
  for (let i = 0; i < 40 && rec.costs.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 50));
    rec = await get(`/recipes/menu/${drink.id}`);
  }
  assert.deepEqual(rec.costs.map((c) => c.cost), [1.7, 1.2], "average is now RM 60 a pack");

  // A size in use can't be emptied, and staff can't set prices.
  assert.equal((await put([{ id: tea.id, recipe_per_unit: null }])).status, 409);
  assert.equal((await put([{ id: tea.id, price: 1 }], staffToken)).status, 403);

  // A prep item that was never made into stock is costed from its own recipe, and a batch takes part of a pack.
  const syrup = (await post("/items", { name: "Costed tea syrup", unit: "ml", cat: "Prep", item_type: "prep" })).data;
  await post(`/recipes/prep/${syrup.id}`, { yield_qty: 1000, lines: [{ item_id: tea.id, qty: 100, in_recipe_unit: true }] });
  await post(`/recipes/menu/${drink.id}`, { lines: [{ item_id: syrup.id, qty: 500 }] });
  assert.equal((await get("/menu")).items.find((m) => m.id === drink.id).cost, 3);
  const made = await post(`/prep/${syrup.id}/produce`, { batches: 1 });
  assert.equal(made.data.avg_cost, 0.006);
  assert.equal((await get("/items")).find((i) => i.id === tea.id).qty, 9.9);
});

// ---------- stage 4: staff and payroll ----------

test("statutory calculations follow the official bands", async () => {
  const P = require("../lib/payroll");
  const t = await P.tablesOn(pool, "2026-12-31");
  const cit = { citizenship: "citizen", epf_extra_pct: 0, socso_24h: true };
  assert.deepEqual([P.epf(1700, cit, 30, t.epf).ee, P.epf(1700, cit, 30, t.epf).er], [187, 221]);
  assert.deepEqual([P.epf(1690, cit, 30, t.epf).ee, P.epf(1690, cit, 30, t.epf).er], [187, 221], "same RM20 band");
  assert.deepEqual([P.epf(5000, cit, 30, t.epf).ee, P.epf(5000, cit, 30, t.epf).er], [550, 650]);
  assert.deepEqual([P.epf(6000, cit, 30, t.epf).ee, P.epf(6000, cit, 30, t.epf).er], [660, 720]);
  assert.deepEqual([P.epf(1700, cit, 61, t.epf).ee, P.epf(1700, cit, 61, t.epf).er], [0, 68]);
  assert.deepEqual([P.epf(1700, { citizenship: "foreign" }, 30, t.epf).ee, P.epf(1700, { citizenship: "foreign" }, 30, t.epf).er], [34, 34]);
  const s = P.socso(4000, cit, 30, "2026-12-31", t.socso);
  assert.deepEqual([s.ee, s.er], [19.75, 69.15]);
  const top = P.socso(8000, cit, 30, "2026-12-31", t.socso);
  assert.deepEqual([top.ee, top.er, top.lindung], [29.75, 104.15, 44.65]);
  assert.equal(P.socso(8000, cit, 30, "2026-05-31", t.socso).lindung, 0, "24-hour scheme starts June 2026");
  assert.equal(P.socso(3000, cit, 62, "2026-12-31", t.socso).ee, 0, "60+ is employment injury only");
  const e = P.eis(8000, cit, 30, t.eis);
  assert.deepEqual([e.ee, e.er], [11.9, 11.9]);
  assert.equal(P.eis(3000, { citizenship: "foreign" }, 30, t.eis).ee, 0);
  const single = { tax_marital: "single", tax_children: 0 };
  const p = P.pcb({ month: 1, prior: { y: 0, k: 0, x: 0, z: 0 }, y1: 5000, k1: 550 }, single, t.pcb);
  assert.equal(p.amount, 110, "RM5,000 single in January");
  assert.equal(P.pcb({ month: 1, prior: { y: 0, k: 0, x: 0, z: 0 }, y1: 2500, k1: 275 }, single, t.pcb).amount, 0, "under the tax threshold");
});

test("staff, roster, clock in/out, leave and a full payroll month", async () => {
  // A staff login linked to an employee record.
  await call("POST", "/users", { token: adminToken, body: { username: "siti", password: "pass1234", role: "staff", full_name: "Siti" } });
  const users = (await call("GET", "/users", { token: adminToken })).data;
  const sitiUser = users.find((u) => u.username === "siti");
  const created = await call("POST", "/employees", {
    token: adminToken,
    body: {
      full_name: "Siti Aminah", user_id: sitiUser.id, ic_no: "900101-10-1234", dob: "1990-01-01", citizenship: "citizen", job_title: "Barista", department: "Bar",
      start_date: "2026-01-01", pay_basis: "monthly", basic_pay: 3000, fixed_allowances: [{ name: "Meal allowance", amount: 100 }],
      bank_name: "Maybank", bank_account: "1234567890", epf_no: "EPF1", socso_no: "SOC1",
    },
  });
  assert.equal(created.status, 201);
  const emp = created.data;
  assert.equal(emp.emp_no, "E001");
  // Staff can't open staff records.
  const sitiToken = await login("siti", "pass1234");
  assert.equal((await call("GET", "/employees", { token: sitiToken })).status, 403);

  // Salary change is recorded as an event.
  await call("PUT", `/employees/${emp.id}`, { token: adminToken, body: { basic_pay: 3200, effective_date: "2026-11-01", change_note: "Annual raise" } });
  const full = (await call("GET", `/employees/${emp.id}`, { token: adminToken })).data;
  assert.ok(full.events.some((e) => e.kind === "salary" && e.details.basic_pay.to === 3200));
  assert.equal(full.leave.find((l) => l.code === "AL").entitled, 8);

  // Public holiday, roster, PIN.
  await call("POST", "/holidays", { token: adminToken, body: { day: "2026-12-25", name: "Christmas" } });
  const sh = await call("POST", "/shifts", { token: adminToken, body: { employee_id: emp.id, day: "2026-12-03", start_time: "09:00", end_time: "18:00", break_mins: 60 } });
  assert.equal(sh.status, 201);
  const copied = await call("POST", "/shifts/copy-week", { token: adminToken, body: { from: "2026-11-30", to: "2026-12-07" } });
  assert.equal(copied.data.copied, 1);
  const roster = (await call("GET", "/shifts?from=2026-12-07&to=2026-12-13", { token: adminToken })).data;
  assert.equal(roster.shifts.length, 1);
  assert.equal(roster.shifts[0].start_time, "09:00");

  // Kiosk clock-in needs the right PIN.
  assert.equal((await call("POST", "/kiosk/clock", { token: adminToken, body: { employee_id: emp.id, pin: "1234" } })).status, 400);
  await call("POST", `/employees/${emp.id}/pin`, { token: adminToken, body: { pin: "1234" } });
  assert.equal((await call("POST", "/kiosk/clock", { token: adminToken, body: { employee_id: emp.id, pin: "9999" } })).status, 401);
  const kin = await call("POST", "/kiosk/clock", { token: adminToken, body: { employee_id: emp.id, pin: "1234" } });
  assert.equal(kin.data.action, "in");
  assert.equal((await call("POST", "/me/clock", { token: sitiToken })).status, 403, "not on the staff list");
  await setRole("siti", "manager");
  const self = await call("POST", "/me/clock", { token: sitiToken });
  assert.equal(self.data.action, "out", "second punch clocks out");

  // Manager records December days: 2 hours overtime, a public holiday worked.
  const a1 = await call("POST", "/attendance", { token: adminToken, body: { employee_id: emp.id, day: "2026-12-03", in_time: "09:20", out_time: "21:00", break_mins: 60 } });
  assert.equal(a1.status, 201);
  assert.equal(a1.data.worked_hours, 10.67);
  assert.equal(a1.data.late_mins, 20);
  assert.equal(a1.data.ot_hours, 2.67);
  const a2 = await call("POST", "/attendance", { token: adminToken, body: { employee_id: emp.id, day: "2026-12-25", in_time: "09:00", out_time: "18:00", break_mins: 60, day_type: "public_holiday" } });
  const ap = await call("POST", "/attendance/approve", { token: adminToken, body: { ids: [a1.data.id, a2.data.id] } });
  assert.equal(ap.data.updated, 2);

  // Staff asks for a correction on their own record.
  const mine = (await call("GET", "/me", { token: sitiToken })).data;
  assert.equal(mine.linked, true);
  const rec = mine.attendance.find((a) => a.id === kin.data.id);
  assert.equal((await call("POST", `/me/attendance/${rec.id}/correction`, { token: sitiToken, body: { out_time: "18:00", reason: "Forgot" } })).status, 200);
  await setRole("siti", "staff");

  // Leave: one unpaid day approved, annual leave over the balance refused.
  const types = (await call("GET", "/leave-types", { token: sitiToken })).data;
  const ul = types.find((t) => t.code === "UL");
  const al = types.find((t) => t.code === "AL");
  const lr = await call("POST", "/me/leave", { token: sitiToken, body: { leave_type_id: ul.id, start_date: "2026-12-10", end_date: "2026-12-10", reason: "Family" } });
  assert.equal(lr.status, 201);
  assert.equal(lr.data.days, 1);
  assert.equal((await call("POST", `/leave-requests/${lr.data.id}/decide`, { token: sitiToken, body: { decision: "approve" } })).status, 403);
  assert.equal((await call("POST", `/leave-requests/${lr.data.id}/decide`, { token: adminToken, body: { decision: "approve" } })).data.status, "approved");
  const big = await call("POST", "/me/leave", { token: sitiToken, body: { leave_type_id: al.id, start_date: "2026-12-14", end_date: "2026-12-24" } });
  const refuse = await call("POST", `/leave-requests/${big.data.id}/decide`, { token: adminToken, body: { decision: "approve" } });
  assert.equal(refuse.status, 400);
  assert.match(refuse.data.error, /left/);
  await call("POST", `/leave-requests/${big.data.id}/cancel`, { token: sitiToken });

  // Payroll for December.
  const run = await call("POST", "/payroll-runs", { token: adminToken, body: { period: "2026-12", pay_date: "2026-12-31" } });
  assert.equal(run.status, 201);
  let detail = (await call("GET", `/payroll-runs/${run.data.id}`, { token: adminToken })).data;
  const row = detail.payslips.find((p) => p.employee_id === emp.id);
  let slip = (await call("GET", `/payslips/${row.id}`, { token: adminToken })).data;
  const line = (code) => slip.lines.find((l) => l.code === code);
  assert.equal(line("basic").amount, 3200);
  const daily = 3200 / 26, hourly = daily / 8;
  assert.equal(line("unpaid_leave").amount, -Math.round(daily * 100) / 100);
  assert.equal(line("overtime").amount, Math.round(2.67 * hourly * 1.5 * 100) / 100);
  assert.equal(line("public_holiday").amount, Math.round(daily * 2 * 100) / 100);
  assert.equal(line("allowance").amount, 100);
  const epfWage = 3200 + 100 - Math.round(daily * 100) / 100;
  assert.equal(slip.epf_wage, Math.round(epfWage * 100) / 100, "overtime isn't EPF wages");
  assert.equal(slip.epf_ee, Math.ceil((Math.ceil(epfWage / 20) * 20 * 11) / 100));
  assert.ok(slip.socso_24h_ee > 0);
  assert.equal(slip.net, Math.round((slip.gross - slip.epf_ee - slip.socso_ee - slip.socso_24h_ee - slip.eis_ee - slip.pcb - slip.zakat - slip.other_deductions) * 100) / 100);
  assert.ok(slip.checks.some((c) => c.includes("not approved")), "the kiosk record is still pending");
  assert.ok(slip.checks.some((c) => c.includes("tax number")) || slip.pcb === 0);

  // Add a bonus and an advance recovery; bonus is taxed as additional pay.
  slip = (await call("PUT", `/payslips/${row.id}`, { token: adminToken, body: { lines: [{ code: "bonus", amount: 1000 }, { code: "advance", amount: 200 }] } })).data;
  assert.equal(line("bonus").amount, 1000);
  assert.equal(slip.other_deductions, 200);
  assert.ok(slip.calc.pcb_yt === 1000);
  const withOverride = (await call("PUT", `/payslips/${row.id}`, { token: adminToken, body: { lines: [{ code: "bonus", amount: 1000 }, { code: "advance", amount: 200 }], overrides: { pcb: 55 } } })).data;
  assert.equal(withOverride.pcb, 55);
  assert.ok(withOverride.checks.some((c) => c.includes("by hand")));

  // Only the owner opens payslips, and an own payslip shows once the payroll is locked.
  assert.equal((await call("GET", "/me/payslips", { token: sitiToken })).status, 403);
  await setRole("siti", "admin");
  assert.equal((await call("GET", "/me/payslips", { token: sitiToken })).data.length, 0);
  assert.equal((await call("POST", `/payroll-runs/${run.data.id}/status`, { token: adminToken, body: { status: "locked" } })).status, 400);
  assert.equal((await call("POST", `/payroll-runs/${run.data.id}/status`, { token: adminToken, body: { status: "approved" } })).data.status, "approved");
  assert.equal((await call("PUT", `/payslips/${row.id}`, { token: adminToken, body: { lines: [] } })).status, 400, "approved payroll can't be edited");
  assert.equal((await call("POST", `/payroll-runs/${run.data.id}/status`, { token: adminToken, body: { status: "locked" } })).data.status, "locked");
  const myslips = (await call("GET", "/me/payslips", { token: sitiToken })).data;
  assert.equal(myslips.length, 1);
  const myslip = (await call("GET", `/me/payslips/${myslips[0].id}`, { token: sitiToken })).data;
  assert.equal(myslip.net, withOverride.net);
  assert.equal(myslip.overrides, undefined);
  assert.equal(myslip.ytd.gross, withOverride.gross);
  await setRole("siti", "staff");
  // Paid attendance can no longer be changed.
  assert.equal((await call("PUT", `/attendance/${a1.data.id}`, { token: adminToken, body: { out_time: "20:00" } })).status, 400);

  for (const kind of ["bank", "epf", "socso", "pcb", "journal"]) {
    const res = await fetch(`${base}/payroll-runs/${run.data.id}/export/${kind}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(res.status, 200, kind);
    const body = await res.text();
    assert.ok(body.includes(kind === "journal" ? "Net salaries payable" : "Siti"), kind);
  }
  for (const key of ["payroll_summary", "labour_cost", "statutory_summary", "overtime_analysis", "payroll_variance", "annual_remuneration", "attendance_exceptions", "leave_taken"]) {
    const r = await call("GET", `/reports/${key}?from=2026-01-01&to=2026-12-31`, { token: adminToken });
    assert.equal(r.status, 200, key);
  }
  // Statutory tables: a new version is added, never overwritten.
  const tables = (await call("GET", "/statutory-tables", { token: adminToken })).data;
  const eis = tables.find((t) => t.kind === "eis");
  const nv = await call("POST", "/statutory-tables", { token: adminToken, body: { kind: "eis", effective_from: "2027-01-01", data: { ...eis.data, ceiling: 7000 }, source: "test" } });
  assert.equal(nv.status, 201);
  assert.equal((await call("POST", "/statutory-tables", { token: adminToken, body: { kind: "eis", effective_from: "2027-01-01", data: "{bad" } })).status, 400);
  assert.equal((await call("GET", "/statutory-tables", { token: adminToken })).data.filter((t) => t.kind === "eis").length, 2);
  assert.equal((await call("POST", "/statutory-tables", { token: sitiToken, body: { kind: "eis" } })).status, 403);
});

// ---------- stage 5: operations, loyalty, Employee of the Month ----------

test("equipment, checklists, temperatures, incidents and training", async () => {
  await call("POST", "/users", { token: adminToken, body: { username: "joe", password: "pass1234", role: "supervisor" } });
  const joe = await login("joe", "pass1234");
  const eq = await call("POST", "/equipment", { token: adminToken, body: { name: "Espresso machine", serial_no: "SN1", location: "Bar", service_every_days: 90 } });
  assert.equal(eq.status, 201);
  assert.ok(eq.data.next_service_date);
  assert.equal((await call("POST", "/equipment", { token: joe, body: { name: "x" } })).status, 403);
  const bd = await call("POST", `/equipment/${eq.data.id}/logs`, { token: joe, body: { kind: "breakdown", description: "Steam wand leaking" } });
  assert.equal(bd.status, 201);
  assert.equal((await call("GET", `/equipment/${eq.data.id}`, { token: joe })).data.status, "broken");
  assert.equal((await call("POST", `/equipment/${eq.data.id}/logs`, { token: joe, body: { kind: "service", description: "x" } })).status, 403);
  await call("PUT", `/maintenance/${bd.data.id}`, { token: adminToken, body: { done: true, cost: 180, downtime_hours: 5, resolution: "Seal replaced" } });
  assert.equal((await call("GET", `/equipment/${eq.data.id}`, { token: joe })).data.status, "working");

  const cl = (await call("GET", "/checklists?day=2026-12-07", { token: joe })).data;
  assert.ok(cl.today.length >= 3, "daily checklists plus the Monday weekly one");
  const t = cl.today[0].template;
  const half = await call("POST", `/checklists/${t.id}/run`, { token: joe, body: { day: "2026-12-07", items: [{ done: true }], finish: true } });
  assert.equal(half.status, 400);
  const items = t.items.map((_, i) => (i === 0 ? { done: false, note: "No soap delivered" } : { done: true }));
  const done = await call("POST", `/checklists/${t.id}/run`, { token: joe, body: { day: "2026-12-07", items, finish: true } });
  assert.equal(done.data.status, "done");
  assert.equal(done.data.completed_by, "joe");
  assert.equal((await call("POST", `/checklist-runs/${done.data.id}/verify`, { token: adminToken })).data.status, "verified");
  assert.equal((await call("POST", `/checklists/${t.id}/run`, { token: joe, body: { day: "2026-12-07", items } })).status, 400, "closed once checked");

  const unit = await call("POST", "/temp-units", { token: adminToken, body: { name: "Bar chiller", kind: "chiller" } });
  assert.equal(unit.data.max_c, 5);
  assert.equal((await call("POST", "/temp-logs", { token: joe, body: { unit_id: unit.data.id, reading_c: 3.5 } })).data.in_range, true);
  assert.equal((await call("POST", "/temp-logs", { token: joe, body: { unit_id: unit.data.id, reading_c: 9 } })).status, 400, "needs a corrective action");
  const bad = await call("POST", "/temp-logs", { token: joe, body: { unit_id: unit.data.id, reading_c: 9, action: "Moved milk to back fridge" } });
  assert.equal(bad.data.in_range, false);
  assert.equal((await call("GET", "/dashboard", { token: adminToken })).data.temp_alerts, 1);
  await call("POST", `/temp-logs/${bad.data.id}/resolve`, { token: adminToken, body: { note: "Door seal fixed" } });
  assert.equal((await call("GET", "/dashboard", { token: adminToken })).data.temp_alerts, 0);

  const inc = await call("POST", "/incidents", { token: joe, body: { kind: "safety", description: "Wet floor near sink, slipped" } });
  assert.equal(inc.status, 201);
  assert.equal((await call("GET", "/incidents", { token: joe })).data.length, 1);
  assert.equal((await call("PUT", `/incidents/${inc.data.id}`, { token: adminToken, body: { action: "Mat added", close: true } })).data.status, "closed");

  const emps = (await call("GET", "/employees", { token: adminToken })).data;
  const tr = await call("POST", "/training", { token: adminToken, body: { employee_id: emps[0].id, skill: "Food handler (typhoid jab & course)", completed_on: "2026-12-02", expires_on: "2029-12-02" } });
  assert.equal(tr.status, 201);
  for (const key of ["operations_log", "maintenance_costs", "training_matrix"]) assert.equal((await call("GET", `/reports/${key}?from=2026-12-01&to=2026-12-31`, { token: adminToken })).status, 200, key);
});

test("customers, points, vouchers and feedback", async () => {
  await call("POST", "/users", { token: adminToken, body: { username: "cash", password: "pass1234", role: "manager" } });
  const cash = await login("cash", "pass1234");
  const a = await call("POST", "/customers", { token: cash, body: { name: "Aisha", phone: "012-345 6789", marketing_consent: true, birthday_month: new Date().getUTCMonth() + 1 } });
  assert.equal(a.status, 201);
  assert.equal(a.data.phone, "+60123456789");
  assert.ok(a.data.consent_at);
  assert.equal((await call("POST", "/customers", { token: cash, body: { name: "Dup", phone: "0123456789" } })).status, 409);
  const b = await call("POST", "/customers", { token: cash, body: { name: "Ben", referred_code: a.data.referral_code.toLowerCase() } });
  assert.equal(b.data.points, 0);
  let aisha = (await call("GET", `/customers/${a.data.id}`, { token: cash })).data;
  assert.equal(aisha.points, 50, "referral bonus");
  assert.equal((await call("GET", "/customers?q=0123456", { token: cash })).data[0].id, a.data.id, "search by phone");
  const earn = await call("POST", `/customers/${a.data.id}/earn`, { token: cash, body: { spend: 23.9 } });
  assert.equal(earn.data.earned, 23);
  assert.equal(earn.data.visits, 1);
  assert.equal((await call("POST", `/customers/${a.data.id}/birthday`, { token: cash })).data.points, 173);
  assert.equal((await call("POST", `/customers/${a.data.id}/birthday`, { token: cash })).status, 400, "once a year");
  assert.equal((await call("POST", `/customers/${a.data.id}/redeem`, { token: cash, body: { points: 500, description: "Free drink" } })).status, 400);
  const red = await call("POST", `/customers/${a.data.id}/redeem`, { token: cash, body: { points: 100, description: "Free Thai milk tea", as_voucher: true } });
  assert.equal(red.data.points, 73);
  const code = red.data.voucher.code;
  assert.equal((await call("POST", "/vouchers/redeem", { token: cash, body: { code: code.toLowerCase() } })).data.status, "redeemed");
  assert.equal((await call("POST", "/vouchers/redeem", { token: cash, body: { code } })).status, 400, "only once");
  const promo = await call("POST", "/vouchers", { token: adminToken, body: { description: "RM5 off, min RM30", value: 5, min_spend: 30, count: 3, prefix: "IG", campaign: "Instagram follow", expires_on: "2026-01-01" } });
  assert.equal(promo.data.length, 3);
  assert.match(promo.data[0].code, /^IG/);
  assert.equal((await call("POST", "/vouchers/redeem", { token: cash, body: { code: promo.data[0].code } })).status, 400, "expired");
  assert.equal((await call("POST", "/vouchers", { token: staffToken, body: { description: "x" } })).status, 403);

  const emps = (await call("GET", "/employees", { token: adminToken })).data;
  const fb = await call("POST", "/feedback", { token: cash, body: { customer_id: a.data.id, kind: "compliment", rating: 5, comment: "Siti was so friendly", employee_id: emps[0].id } });
  assert.equal(fb.data.status, "resolved");
  const cp = await call("POST", "/feedback", { token: cash, body: { kind: "complaint", rating: 2, comment: "Drink too sweet", channel: "Google review" } });
  assert.equal(cp.data.status, "open");
  assert.equal((await call("PUT", `/feedback/${cp.data.id}`, { token: adminToken, body: { recovery_action: "Replied and offered voucher", resolve: true } })).data.status, "resolved");

  assert.equal((await call("POST", `/customers/${b.data.id}/forget`, { token: adminToken })).status, 200);
  const ben = (await call("GET", `/customers/${b.data.id}`, { token: adminToken })).data;
  assert.equal(ben.name, "Removed customer");
  assert.equal(ben.phone, null);
  for (const key of ["loyalty_summary", "customer_feedback"]) assert.equal((await call("GET", `/reports/${key}?from=2026-01-01&to=2026-12-31`, { token: adminToken })).status, 200, key);
});

test("Employee of the Month: scoring, review, nominations and approval", async () => {
  await setRole("siti", "manager");
  const siti = await login("siti", "pass1234");
  const mine = (await call("GET", "/me/eotm", { token: siti })).data;
  assert.ok(mine.colleagues.length >= 0);
  // Nominations are for the current month.
  const emps = (await call("GET", "/employees", { token: adminToken })).data;
  const sitiEmp = emps.find((e) => e.username === "siti");
  const other = await call("POST", "/employees", { token: adminToken, body: { full_name: "Lee Wei", department: "Bar", start_date: "2025-01-01", user_id: null } });
  const nom = await call("POST", "/me/eotm/nominate", { token: siti, body: { nominee_id: other.data.id, reason: "Covered my shift and trained the new barista" } });
  assert.equal(nom.status, 201);
  assert.equal((await call("POST", "/me/eotm/nominate", { token: siti, body: { nominee_id: other.data.id, reason: "Again, helped a lot today" } })).status, 409);
  assert.equal((await call("POST", "/me/eotm/nominate", { token: siti, body: { nominee_id: sitiEmp.id, reason: "I am the best at everything" } })).status, 400);

  const month = mine.month;
  const p = await call("POST", "/eotm", { token: adminToken, body: { period: month } });
  assert.equal(p.status, 201);
  let d = (await call("GET", `/eotm/${p.data.id}`, { token: adminToken })).data;
  const lee = d.scores.find((s) => s.employee_id === other.data.id);
  assert.equal(lee.auto.teamwork.score, 70, "one nomination");
  assert.match(lee.auto.attendance.evidence, /No attendance/);
  assert.ok(lee.flags.some((f) => f.includes("No score yet")));
  // Manager must give a reason.
  assert.equal((await call("PUT", `/eotm/${p.data.id}/scores/${other.data.id}`, { token: adminToken, body: { manual: { manager: { score: 90 } } } })).status, 400);
  await call("PUT", `/eotm/${p.data.id}/scores/${other.data.id}`, { token: adminToken, body: { manual: { manager: { score: 95, reason: "Ran the bar alone during the rush" }, service: { score: 90, reason: "Mystery shopper visit" } } } });
  d = (await call("GET", `/eotm/${p.data.id}`, { token: adminToken })).data;
  const lee2 = d.scores.find((s) => s.employee_id === other.data.id);
  assert.ok(lee2.total > 0);
  // Staff sees own breakdown and can ask for a correction while in review.
  const myScores = (await call("GET", "/me/eotm", { token: siti })).data.scores;
  assert.equal(myScores.length, 1);
  assert.equal((await call("POST", `/me/eotm/${myScores[0].id}/correction`, { token: siti, body: { text: "I did the closing checklist every day" } })).status, 200);
  // Approval: picking someone other than the top scorer needs a reason.
  const top = d.scores.find((s) => !s.provisional && s.total != null);
  const notTop = d.scores.find((s) => s.employee_id !== top.employee_id);
  assert.equal((await call("POST", `/eotm/${p.data.id}/approve`, { token: adminToken, body: { winner_employee_id: notTop.employee_id } })).status, 400);
  const ok = await call("POST", `/eotm/${p.data.id}/approve`, { token: adminToken, body: { winner_employee_id: top.employee_id, award: "RM100 voucher", tie_break_note: d.tie ? "Panel decision: more service evidence" : undefined } });
  assert.equal(ok.data.status, "approved");
  assert.match(ok.data.announcement, /Employee of the Month/);
  assert.equal((await call("POST", `/me/eotm/${myScores[0].id}/correction`, { token: siti, body: { text: "late" } })).status, 400, "closed after approval");
  assert.equal((await call("GET", "/me/eotm", { token: siti })).data.winners.length, 1);
  assert.equal((await call("GET", `/reports/eotm_history?from=2026-01-01&to=2027-12-31`, { token: adminToken })).status, 200);
  await setRole("siti", "staff");
  for (const p of ["/eotm", "/me/eotm"]) assert.equal((await call("GET", p, { token: siti })).status, 403, p);
});

test("attendance file upload: punches and daily layouts, staff matching, replace", async () => {
  const emps = (await call("GET", "/employees", { token: adminToken })).data;
  const siti = emps.find((e) => e.full_name === "Siti Aminah");
  const lee = emps.find((e) => e.full_name === "Lee Wei");
  const rows = [
    ["Attendance report"],
    ["No.", "AC-No.", "Name", "Time", "State"],
    ["1", "1", "SITI", "04/01/2027 08:58:10", "C/In"],
    ["2", "1", "SITI", "04/01/2027 13:00", "C/Out"],
    ["3", "1", "SITI", "04/01/2027 14:00", "C/In"],
    ["4", "1", "SITI", "04/01/2027 18:00", "C/Out"],
    ["5", "77", "Lee Wei", "04/01/2027 10:00", "C/In"],
    ["6", "77", "Lee Wei", "04/01/2027 10:01", "C/In"],
    ["7", "77", "Lee Wei", "05/01/2027 10:00", "C/In"],
    ["8", "77", "Lee Wei", "05/01/2027 7:30 PM", "C/Out"],
  ];
  const prev = await call("POST", "/attendance/import/preview", { token: adminToken, body: { rows } });
  assert.equal(prev.status, 200);
  assert.equal(prev.data.records.length, 3);
  assert.equal(prev.data.people.find((p) => p.key === "1").employee_id, null, "device ID 1 isn't a staff number");
  assert.equal(prev.data.people.find((p) => p.key === "77").employee_id, lee.id, "matched by name");
  assert.equal((await call("POST", "/attendance/import/preview", { token: staffToken, body: { rows } })).status, 403);

  const imp = await call("POST", "/attendance/import", { token: adminToken, body: { rows, map: { 1: siti.id }, filename: "attlog.csv", default_break_mins: 60 } });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.added, 3);
  assert.equal(imp.data.missing_out, 1);
  let list = (await call("GET", "/attendance?from=2027-01-04&to=2027-01-05", { token: adminToken })).data;
  const s1 = list.find((a) => a.employee_id === siti.id);
  assert.equal(s1.in_time, "08:58");
  assert.equal(s1.out_time, "18:00");
  assert.equal(s1.break_mins, 60, "break from the two middle punches");
  assert.equal(s1.worked_hours, 8.03);
  assert.equal(s1.status, "pending");
  assert.equal(s1.source, "import");
  const l1 = list.find((a) => a.employee_id === lee.id && a.day === "2027-01-04");
  assert.equal(l1.status, "open", "single punch: no clock-out");
  const l2 = list.find((a) => a.employee_id === lee.id && a.day === "2027-01-05");
  assert.equal(l2.break_mins, 60, "default break");
  assert.equal(l2.worked_hours, 8.5);

  // Next upload: device ID 1 is remembered; a daily file replaces Lee's days and can approve straight away.
  assert.equal((await call("POST", "/attendance/import/preview", { token: adminToken, body: { rows } })).data.people.find((p) => p.key === "1").employee_id, siti.id);
  const daily = [
    ["Emp ID", "Employee Name", "Department", "Date", "Clock In", "Clock Out"],
    ["", "Lee Wei", "Bar", "2027-01-04", "9:00 AM", "6:00 PM"],
    ["", "Nobody Here", "Bar", "2027-01-04", "9:00", "18:00"],
  ];
  const imp2 = await call("POST", "/attendance/import", { token: adminToken, body: { rows: daily, approve: true, default_break_mins: 30 } });
  assert.equal(imp2.data.added, 1);
  assert.equal(imp2.data.replaced, 1);
  assert.equal(imp2.data.skipped.no_staff, 1);
  list = (await call("GET", "/attendance?from=2027-01-04&to=2027-01-04", { token: adminToken })).data;
  const l1b = list.filter((a) => a.employee_id === lee.id);
  assert.equal(l1b.length, 1);
  assert.equal(l1b[0].status, "approved");
  assert.equal(l1b[0].worked_hours, 8.5);
  assert.equal((await call("POST", "/attendance/import", { token: adminToken, body: { rows: [["a", "b"], ["1", "2"]] } })).status, 400);
});

test("stock count: one-click submit and approve carry the numbers", async () => {
  const c = (await call("POST", "/counts", { token: adminToken, body: { category: "Dairies" } })).data;
  const sheet = (await call("GET", `/counts/${c.id}`, { token: adminToken })).data;
  const before = (await call("GET", "/items", { token: adminToken })).data;
  const lines = sheet.lines.map((l, i) => ({ id: l.id, counted: i === 0 ? l.expected + 2 : l.expected, reason: i === 0 ? "found extra" : "" }));
  assert.equal((await call("PUT", `/counts/${c.id}`, { token: adminToken, body: { lines: [{ id: lines[0].id, counted: 1 }] } })).status, 200);
  const sub = await call("POST", `/counts/${c.id}/submit`, { token: adminToken, body: { lines } });
  assert.equal(sub.status, 200);
  const ap = await call("POST", `/counts/${c.id}/approve`, { token: adminToken, body: { lines } });
  assert.equal(ap.data.adjusted, 1);
  const item = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === sheet.lines[0].item_id);
  assert.equal(item.qty, before.find((i) => i.id === item.id).qty + 2);
  const mv = (await call("GET", `/movements?item_id=${item.id}&limit=1`, { token: adminToken })).data[0];
  assert.equal(mv.reason, "count");
  assert.equal(mv.change, 2);
  assert.match(mv.note, /found extra/);
  assert.equal(mv.value, Math.round(2 * item.avg_cost * 100) / 100);
  assert.equal((await call("POST", `/counts/${c.id}/approve`, { token: adminToken })).status, 400, "already closed");
});

test("cash flow: accounts, money in/out, bank-in with proof, counts and checks", async () => {
  const t = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const nope = await call("GET", "/cash/meta", { token: staffToken });
  assert.equal(nope.status, 403, "staff can't see cash");

  const drawer = await call("POST", "/cash/accounts", { token: adminToken, body: { name: "Cash drawer", kind: "cash", opening_balance: 200, opening_date: t, invoice_methods: ["cash"] } });
  assert.equal(drawer.status, 201);
  assert.equal(drawer.data.balance, 200);
  const bank = (await call("POST", "/cash/accounts", { token: adminToken, body: { name: "Maybank", kind: "bank", opening_balance: 5000, opening_date: t } })).data;
  assert.equal((await call("POST", "/cash/accounts", { token: adminToken, body: { name: "cash DRAWER" } })).status, 400, "duplicate name");

  // Before the start date and in the future are refused.
  assert.equal((await call("POST", "/cash/entries", { token: adminToken, body: { account_id: drawer.data.id, entry_date: "2020-01-01", direction: "in", amount: 1, category: "Cash sales" } })).status, 400);
  assert.equal((await call("POST", "/cash/entries", { token: adminToken, body: { account_id: drawer.data.id, entry_date: "2099-01-01", direction: "in", amount: 1, category: "Cash sales" } })).status, 400);

  const cm = (await call("GET", "/cash/meta", { token: adminToken })).data;
  assert.ok(cm.out_categories.includes("Ingredients & groceries") && cm.out_categories.includes("Gas"), "cafe money-out list");
  assert.ok(cm.in_categories.includes("GrabFood / Foodpanda / ShopeeFood payout"), "cafe money-in list");
  const sale = await call("POST", "/cash/entries", { token: adminToken, body: { account_id: drawer.data.id, entry_date: t, direction: "in", amount: 1350.5, category: "Cash sales" } });
  assert.equal(sale.status, 201);
  await call("POST", "/cash/entries", { token: adminToken, body: { account_id: drawer.data.id, entry_date: t, direction: "out", amount: 50.5, category: "Petty cash expense", description: "Ice" } });
  // Cash invoice payments dated today land in the drawer automatically.
  const { rows: pay } = await pool.query("SELECT COALESCE(sum(CASE WHEN v.kind = 'credit_note' THEN -p.amount ELSE p.amount END), 0)::float AS s FROM payments p JOIN invoices v ON v.id = p.invoice_id WHERE p.method = 'cash' AND p.paid_on >= $1", [t]);
  let meta = (await call("GET", "/cash/meta", { token: adminToken })).data;
  const drawerBal = Math.round((200 + 1350.5 - 50.5 - pay[0].s) * 100) / 100;
  assert.equal(meta.accounts.find((a) => a.id === drawer.data.id).balance, drawerBal);

  // Can't bank in more than the drawer holds.
  assert.equal((await call("POST", "/cash/transfers", { token: adminToken, body: { from_account_id: drawer.data.id, to_account_id: bank.id, entry_date: t, amount: drawerBal + 1 } })).status, 400);
  await call("PUT", `/cash/accounts/${drawer.data.id}`, { token: adminToken, body: { float_amount: 200 } });
  const bi = await call("POST", "/cash/transfers", { token: adminToken, body: { from_account_id: drawer.data.id, to_account_id: bank.id, entry_date: t, amount: 1000, reference: "SLIP-1" } });
  assert.equal(bi.status, 201);
  assert.equal(bi.data.category, "Bank in");
  let ov = (await call("GET", `/cash/overview?from=${t}&to=${t}`, { token: adminToken })).data;
  assert.equal(ov.bankins_no_proof, 1);
  assert.equal(ov.in_bank, 6000);
  assert.ok(!ov.by_category.some((c) => c.category === "Bank in"), "own transfers left out of money in/out");

  // Attach the slip: both halves get it.
  const up = await fetch(base + "/cash-files", { method: "POST", headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/pdf", "X-Filename": "slip.pdf" }, body: Buffer.from("%PDF-1.4 slip") });
  assert.equal(up.status, 201);
  const doc = await up.json();
  assert.equal((await call("PUT", "/cash/proof", { token: adminToken, body: { source: "entry", id: bi.data.id, document_id: doc.id } })).status, 200);
  ov = (await call("GET", "/cash/overview", { token: adminToken })).data;
  assert.equal(ov.bankins_no_proof, 0);
  const file = await fetch(base + `/cash-files/${doc.id}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(await file.text(), "%PDF-1.4 slip");

  // Ledger with running balance for the bank.
  const led = (await call("GET", `/cash/ledger?account_id=${bank.id}&from=${t}&to=${t}`, { token: adminToken })).data;
  assert.equal(led.opening, 5000);
  assert.equal(led.closing, 6000);
  const line = led.rows.find((r) => r.transfer_id);
  assert.equal(line.other_account, "Cash drawer");
  assert.equal(line.document_id, doc.id);
  const carry = Math.round((drawerBal - 1000 - 200) * 100) / 100;
  assert.match(line.description, /float RM 200.00 kept/);
  const outLine = (await call("GET", `/cash/ledger?account_id=${drawer.data.id}&from=${t}&to=${t}`, { token: adminToken })).data.rows.find((r) => r.transfer_id);
  assert.equal(outLine.carried, carry);
  assert.equal((await call("GET", "/cash/meta", { token: adminToken })).data.bankin_step, 10);

  // Tick against the statement; a ticked line can't be deleted until unticked.
  assert.equal((await call("POST", "/cash/verify", { token: adminToken, body: { source: "entry", id: line.id } })).status, 200);
  assert.equal((await call("DELETE", `/cash/entries/${bi.data.id}`, { token: adminToken })).status, 400);
  await call("POST", "/cash/verify", { token: adminToken, body: { source: "entry", id: line.id, verified: false } });

  // Cash count short by RM 10, booked as an adjustment.
  const expected = Math.round((drawerBal - 1000) * 100) / 100;
  const chk = await call("POST", "/cash/checks", { token: adminToken, body: { account_id: drawer.data.id, check_date: t, counted: expected - 10, adjust: true, note: "Closing count" } });
  assert.equal(chk.status, 201);
  assert.equal(chk.data.expected, expected);
  assert.equal(chk.data.difference, -10);
  meta = (await call("GET", "/cash/meta", { token: adminToken })).data;
  assert.equal(meta.accounts.find((a) => a.id === drawer.data.id).balance, expected - 10);
  const again = await call("POST", "/cash/checks", { token: adminToken, body: { account_id: drawer.data.id, check_date: t, counted: expected - 10 } });
  assert.equal(again.data.difference, 0, "balanced after the adjustment");

  // Deleting the bank-in removes both halves; the audit log has it.
  assert.equal((await call("DELETE", `/cash/entries/${bi.data.id}`, { token: adminToken })).status, 204);
  meta = (await call("GET", "/cash/meta", { token: adminToken })).data;
  assert.equal(meta.accounts.find((a) => a.id === bank.id).balance, 5000);
  const { rows: au } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'cash.%'");
  assert.ok(au[0].n >= 8);

  // Dashboard shows the cash tiles.
  const dash = (await call("GET", "/dashboard", { token: adminToken })).data;
  assert.equal(dash.cash_accounts, 2);
  assert.equal(typeof dash.cash_on_hand, "number");
});

test("cash flow: Excel download has a summary and a sheet per account", async () => {
  const ExcelJS = require("exceljs");
  const res = await fetch(base + "/cash/export.xlsx", { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /spreadsheetml/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual(wb.worksheets.map((w) => w.name), ["Summary", "Cash drawer", "Maybank"]);
  const ws = wb.getWorksheet("Cash drawer");
  assert.equal(ws.getRow(4).getCell(1).value, "Date");
  assert.equal(ws.getRow(4).getCell(8).value, "Not yet banked after (RM)");
  assert.ok(ws.getRow(6).getCell(1).value instanceof Date, "dates are real dates");
  assert.equal(ws.getRow(6).getCell(1).numFmt, "d mmm yyyy");
  assert.ok(ws.getColumn(1).width >= 12);
  const sumText = [];
  wb.getWorksheet("Summary").eachRow((r) => sumText.push(String(r.getCell(1).value)));
  assert.ok(sumText.includes("of which NOT YET BANKED") && sumText.includes("Cash not yet banked"));
  assert.equal((await fetch(base + "/cash/export.xlsx", { headers: { Authorization: `Bearer ${staffToken}` } })).status, 403);
});

test("cash flow: monthly cash sales and bank-in reports", async () => {
  const ExcelJS = require("exceljs");
  const t = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(r.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
    return wb.worksheets[0];
  };
  const sales = await get(`/cash/report/sales.xlsx?month=${t.slice(0, 7)}`);
  const days = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)), 0)).getUTCDate();
  assert.equal(sales.rowCount, 4 + days + 1, "one row per day plus total");
  const last = sales.getRow(sales.rowCount);
  assert.match(String(last.getCell(1).value), /^Total for/);
  assert.equal(last.getCell(2).value, 1350.5);
  const bi = await get(`/cash/report/bankins.xlsx?month=${t.slice(0, 7)}`);
  assert.equal(bi.getRow(4).getCell(5).value, "Balance left to bank next time (RM)");
});

test("cup supply: prices, orders, delivery takes stock, payments land in cash flow", async () => {
  const t = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const as = (token) => (method, p, body) => call(method, p, { token, body });
  const boss = as(adminToken);
  const get = async () => (await boss("GET", "/supply")).data;
  assert.equal((await as(staffToken)("GET", "/supply")).status, 403, "staff can't see it");

  // The cups and lids already in stock are on the list, waiting for a price.
  let d = await get();
  assert.ok(d.products.length >= 5 && d.products.every((p) => p.price == null && /cup|lid/i.test(p.name)));
  const [cup, lid] = [d.products.find((p) => p.name === "PET 12oz Cup"), d.products.find((p) => p.name === "PET 12oz Flat Lid")];
  await boss("POST", `/items/${cup.id}/adjust`, { change: 50, reason: "in", unit_cost: 8 });
  await boss("POST", `/items/${lid.id}/adjust`, { change: 50, reason: "in" });
  const stockOf = async (id) => (await get()).products.find((p) => p.id === id).stock;
  const start = await stockOf(cup.id);

  const shop = await boss("POST", "/supply/shops", { name: "Shop A", terms_days: 14, prices: { [lid.id]: 5 } });
  assert.equal(shop.status, 201);
  assert.equal((await boss("POST", "/supply/shops", { name: "shop a" })).status, 400, "duplicate name");
  const lines = [{ item_id: cup.id, qty: 10 }, { item_id: lid.id, qty: 10 }];
  assert.equal((await boss("POST", "/supply/orders", { shop_id: shop.data.id, lines })).status, 400, "cup has no price yet");
  await boss("PUT", `/supply/products/${cup.id}`, { price: 10.5 });
  await boss("PUT", `/supply/products/${lid.id}`, { price: 5.5 });
  assert.equal((await boss("POST", "/supply/orders", { shop_id: shop.data.id, lines: [] })).status, 400);
  assert.equal((await boss("POST", "/supply/orders", { shop_id: shop.data.id, lines: [lines[0], lines[0]] })).status, 400);
  const order = await boss("POST", "/supply/orders", { shop_id: shop.data.id, lines });
  assert.equal(order.status, 201);
  assert.equal(order.data.total, 155, "special lid price used");

  // A later price change leaves the order alone, also when its quantity changes.
  await boss("PUT", `/supply/products/${cup.id}`, { price: 11 });
  const changed = await boss("PUT", `/supply/orders/${order.data.id}`, { shop_id: shop.data.id, lines: [{ item_id: cup.id, qty: 12 }, lines[1]] });
  assert.equal(changed.data.total, 176);

  // Too many cups: nothing moves, not even the line that was in stock.
  const big = await boss("POST", "/supply/orders", { shop_id: shop.data.id, lines: [{ item_id: cup.id, qty: 1 }, { item_id: lid.id, qty: 99999 }] });
  assert.equal((await boss("POST", `/supply/orders/${big.data.id}/deliver`, {})).status, 400);
  assert.equal(await stockOf(cup.id), start);
  assert.equal((await boss("POST", `/supply/orders/${big.data.id}/cancel`)).status, 200);
  assert.equal((await boss("POST", `/supply/orders/${big.data.id}/deliver`, {})).status, 400, "cancelled");

  assert.equal((await boss("POST", "/supply/payments", { shop_id: shop.data.id, amount: 1 })).status, 400, "nothing owed before delivery");
  const twice = await Promise.all([1, 2].map(() => boss("POST", `/supply/orders/${order.data.id}/deliver`, {})));
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 400], "a double click delivers once");
  assert.equal(await stockOf(cup.id), start - 12);
  d = await get();
  assert.equal(d.shops[0].owed, 176);
  assert.equal(d.orders.find((o) => o.id === order.data.id).left, 176);
  assert.ok(d.orders.find((o) => o.id === order.data.id).lines[0].unit_cost > 0);

  // Payment: not more than owed, shows as money in, and can only be deleted from here.
  const drawer = d.accounts.find((a) => a.kind === "cash");
  const balance = async () => (await boss("GET", "/cash/meta")).data.accounts.find((a) => a.id === drawer.id).balance;
  const before = await balance();
  assert.equal((await boss("POST", "/supply/payments", { shop_id: shop.data.id, account_id: drawer.id, amount: 176.01 })).status, 400);
  assert.equal((await boss("POST", "/supply/payments", { shop_id: shop.data.id, amount: 100 })).status, 400, "account needed");
  const pay = await boss("POST", "/supply/payments", { shop_id: shop.data.id, account_id: drawer.id, amount: 100 });
  assert.equal(pay.status, 201);
  assert.equal(Math.round((await balance()) * 100), Math.round((before + 100) * 100));
  assert.equal((await get()).shops[0].owed, 76);
  const entry = (await boss("GET", `/cash/ledger?from=${t}&to=${t}`)).data.rows.find((r) => r.category === "Cup supply");
  assert.equal(entry.description, "Shop A");
  assert.equal((await boss("DELETE", `/cash/entries/${entry.id}`)).status, 400);
  assert.equal((await boss("PUT", `/cash/entries/${entry.id}`, { amount: 5 })).status, 400);
  assert.equal((await boss("POST", `/supply/orders/${order.data.id}/undo-delivery`)).status, 400, "already partly paid");

  // The late flag follows the pay-by date.
  await pool.query("UPDATE supply_orders SET pay_by = $1::date - 1 WHERE id = $2", [t, order.data.id]);
  assert.equal((await get()).shops[0].late, 76);

  const ExcelJS = require("exceljs");
  const r = await fetch(`${base}/supply/report.xlsx?month=${t.slice(0, 7)}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  const ws = wb.worksheets[0];
  assert.equal(ws.getRow(5).getCell(4).value, "12 × PET 12oz Cup, 10 × PET 12oz Flat Lid");
  assert.equal(ws.getRow(6).getCell(5).value, 176);

  assert.equal((await boss("DELETE", `/supply/payments/${pay.data.id}`)).status, 204);
  assert.equal(await balance(), before);
  assert.equal((await boss("POST", `/supply/orders/${order.data.id}/undo-delivery`)).status, 200);
  assert.equal(await stockOf(cup.id), start);
  assert.equal((await get()).shops[0].owed, 0);
  assert.equal((await boss("DELETE", `/supply/shops/${shop.data.id}`)).status, 400, "has orders");
});

// ---------- security ----------

test("security: safety headers on pages and API, no cross-site API access", async () => {
  const page = await fetch(base.replace(/\/api$/, "/"));
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal(page.headers.get("x-powered-by"), null);
  const html = await page.text();
  assert.doesNotMatch(html, /<script>|\son[a-z]+=/i, "no inline scripts or handlers");
  const api = await fetch(base + "/health", { headers: { Origin: "https://evil.example" } });
  assert.equal(api.headers.get("access-control-allow-origin"), null);
  assert.equal(api.headers.get("cache-control"), "no-store");
});

test("security: no inline event handlers in the app's scripts", () => {
  const dir = path.join(__dirname, "..", "public", "js");
  for (const f of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), "utf8"), /\son(click|change|input|submit|load|error)="/, f);
  }
});

test("security: too many wrong passwords locks that login for a while", async () => {
  const { loginLimiter } = require("../lib/security");
  await call("POST", "/users", { token: adminToken, body: { username: "guessme", password: "rightpass1" } });
  for (let i = 0; i < 8; i++) assert.equal((await call("POST", "/auth/login", { body: { username: "guessme", password: "wrong" + i } })).status, 401);
  const locked = await call("POST", "/auth/login", { body: { username: "guessme", password: "rightpass1" } });
  assert.equal(locked.status, 429);
  assert.match(locked.data.error, /wait/);
  // other people can still log in
  assert.equal((await call("POST", "/auth/login", { body: { username: "boss", password: "secret1" } })).status, 200);
  loginLimiter.reset();
  assert.equal((await call("POST", "/auth/login", { body: { username: "guessme", password: "rightpass1" } })).status, 200);
});

test("security: short passwords refused; password change signs out old logins", async () => {
  assert.equal((await call("POST", "/users", { token: adminToken, body: { username: "shorty", password: "1234567" } })).status, 400);
  await call("POST", "/users", { token: adminToken, body: { username: "mover", password: "firstpass1" } });
  const t1 = (await call("POST", "/auth/login", { body: { username: "mover", password: "firstpass1" } })).data.token;
  const t2 = (await call("POST", "/auth/login", { body: { username: "mover", password: "firstpass1" } })).data.token;
  const ch = await call("POST", "/auth/password", { token: t1, body: { currentPassword: "firstpass1", newPassword: "secondpass2" } });
  assert.equal(ch.status, 200);
  assert.ok(ch.data.token);
  assert.equal((await call("GET", "/auth/me", { token: t2 })).status, 401, "other device signed out");
  assert.equal((await call("GET", "/auth/me", { token: t1 })).status, 401, "old token on this device too");
  assert.equal((await call("GET", "/auth/me", { token: ch.data.token })).status, 200, "fresh token works");

  // an admin reset signs the person out too
  const users = (await call("GET", "/users", { token: adminToken })).data;
  const id = users.find((u) => u.username === "mover").id;
  assert.equal((await call("PUT", `/users/${id}`, { token: adminToken, body: { password: "thirdpass3" } })).status, 200);
  assert.equal((await call("GET", "/auth/me", { token: ch.data.token })).status, 401);
});

test("security: tokens signed another way are refused", async () => {
  const jwt = require("jsonwebtoken");
  const forged = jwt.sign({ sub: 1, username: "boss", role: "admin" }, "", { algorithm: "none" });
  assert.equal((await call("GET", "/auth/me", { token: forged })).status, 401);
});

test("security: Supabase public API roles can't read any table", async () => {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity"
  );
  assert.equal(rows[0].n, 0, "row level security is on for every table");
  const client = await pool.connect();
  try {
    await client.query("SET ROLE anon");
    await assert.rejects(client.query("SELECT * FROM users"), /permission denied/);
  } finally {
    await client.query("RESET ROLE");
    client.release();
  }
  // the app itself still reads normally
  assert.equal((await call("GET", "/items", { token: adminToken })).status, 200);
});

test("staff: a staff profile can be deleted; locked payslips stay readable", async () => {
  // A new staff member with a roster shift and a mark: everything goes with them.
  const fresh = (await call("POST", "/employees", { token: adminToken, body: { full_name: "Temp Helper", start_date: "2026-12-01", user_id: null } })).data;
  await call("POST", "/shifts", { token: adminToken, body: { employee_id: fresh.id, day: "2026-12-20", start_time: "09:00", end_time: "18:00", break_mins: 60 } });
  const siti = (await call("GET", "/employees?all=1", { token: adminToken })).data.find((e) => e.full_name === "Siti Aminah");
  const sitiToken = await login("siti", "pass1234");
  assert.equal((await call("DELETE", `/employees/${fresh.id}`, { token: sitiToken })).status, 403, "only HR / admin can delete");

  const gone = await call("DELETE", `/employees/${fresh.id}`, { token: adminToken });
  assert.equal(gone.status, 200);
  assert.equal(gone.data.payslips_kept, 0);
  assert.equal((await call("GET", `/employees/${fresh.id}`, { token: adminToken })).status, 404);
  const { rows: shifts } = await pool.query("SELECT 1 FROM shifts WHERE employee_id = $1", [fresh.id]);
  assert.equal(shifts.length, 0);

  // Siti has a locked payslip: the profile goes, the payslip stays with her name.
  const run = (await call("GET", "/payroll-runs", { token: adminToken })).data.find((r) => r.period === "2026-12");
  const del = await call("DELETE", `/employees/${siti.id}`, { token: adminToken });
  assert.equal(del.status, 200);
  assert.equal(del.data.payslips_kept, 1);
  const detail = (await call("GET", `/payroll-runs/${run.id}`, { token: adminToken })).data;
  const slip = detail.payslips.find((s) => s.full_name === "Siti Aminah");
  assert.ok(slip, "payslip still listed");
  assert.equal((await call("GET", `/payslips/${slip.id}`, { token: adminToken })).status, 200);
  const r = await call("GET", "/reports/payroll_summary?from=2026-01-01&to=2026-12-31", { token: adminToken });
  assert.equal(r.status, 200);
  assert.equal((await call("DELETE", `/employees/${siti.id}`, { token: adminToken })).status, 404);
});

// ---------- who can do what ----------

test("roles: old roles from before are moved over, never upwards", async () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "database", "migrations", "017_four_roles.sql"), "utf8");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE users DROP CONSTRAINT users_role_check");
    for (const role of ["storekeeper", "finance", "hr", "cashier", "kitchen"]) await db.query("INSERT INTO users (username, password_hash, role) VALUES ($1, 'x', $1)", [role]);
    await db.query(sql);
    const { rows } = await db.query("SELECT username, role FROM users WHERE password_hash = 'x'");
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.username, r.role])), { storekeeper: "supervisor", finance: "staff", hr: "staff", cashier: "staff", kitchen: "staff" });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("roles: each role opens exactly what the owner listed", async () => {
  const tokens = {};
  for (const role of ["manager", "supervisor", "staff"]) {
    await call("POST", "/users", { token: adminToken, body: { username: `r-${role}`, password: "pass1234", role } });
    tokens[role] = await login(`r-${role}`, "pass1234");
  }
  const day = "from=2026-12-01&to=2026-12-31";
  // path: who gets in (the owner always does)
  const pages = {
    "/shifts": ["manager", "supervisor", "staff"],
    "/me": ["manager", "supervisor", "staff"],
    "/items": ["manager", "supervisor"],
    "/counts": ["manager", "supervisor"],
    "/invoices": ["manager", "supervisor"],
    "/checklists": ["manager", "supervisor"],
    "/cash/overview": ["manager", "supervisor"],
    [`/cash/ledger?${day}`]: ["manager", "supervisor"],
    "/dashboard": ["manager"],
    "/menu": ["manager"],
    "/purchase-orders": ["manager"],
    "/employees": ["manager"],
    "/attendance": ["manager"],
    "/leave-requests": ["manager"],
    "/customers": ["manager"],
    "/eotm": ["manager"],
    "/supply": ["manager"],
    "/users": ["manager"],
    [`/reports/movements?${day}`]: ["manager"],
    [`/reports/count_variance?${day}`]: ["manager"],
    "/payroll-runs": [],
    "/me/payslips": [],
    "/statutory-tables": [],
    "/audit": [],
    [`/reports/payments?${day}`]: [],
    "/reports/payables_ageing": [],
    [`/reports/expenses_by_category?${day}`]: [],
    [`/reports/payroll_summary?${day}`]: [],
  };
  for (const [p, who] of Object.entries(pages)) {
    assert.equal((await call("GET", p, { token: adminToken })).status, 200, `owner ${p}`);
    for (const [role, token] of Object.entries(tokens)) assert.equal((await call("GET", p, { token })).status, who.includes(role) ? 200 : 403, `${role} ${p}`);
  }
  // Payments and approvals.
  for (const [role, token] of Object.entries(tokens)) {
    assert.equal((await call("POST", "/invoices/1/payments", { token, body: { amount: 1 } })).status, 403, `${role} pays invoices`);
    assert.equal((await call("POST", "/supply/payments", { token, body: { amount: 1 } })).status, 403, `${role} takes shop payments`);
    assert.equal((await call("POST", "/payroll-runs/1/status", { token, body: { status: "approved" } })).status, 403, `${role} approves payroll`);
    assert.equal((await call("POST", "/cash/verify", { token, body: { id: 1 } })).status, 403, `${role} ticks the bank statement`);
  }
  assert.equal((await call("POST", "/roster-marks", { token: tokens.supervisor, body: {} })).status, 404);
  assert.equal((await call("POST", "/shifts", { token: tokens.supervisor, body: {} })).status, 403, "the schedule is read only");
});

test("roles: managers get no payment or salary figures inside the pages they can open", async () => {
  const mgr = await login("r-manager", "pass1234");
  const inv = (await call("GET", "/invoices", { token: adminToken })).data;
  assert.ok(inv.some((v) => v.payment_status === "paid"));
  for (const v of (await call("GET", "/invoices", { token: mgr })).data) for (const k of ["paid", "balance", "payment_status", "overdue"]) assert.ok(!(k in v), k);
  const one = (await call("GET", `/invoices/${inv.find((v) => v.payment_status === "paid").id}`, { token: mgr })).data;
  for (const k of ["paid", "balance", "payments"]) assert.ok(!(k in one), k);
  for (const s of (await call("GET", "/suppliers", { token: mgr })).data) for (const k of ["balance", "total_spend", "bank_details"]) assert.ok(!(k in s), k);

  const d = (await call("GET", "/dashboard", { token: mgr })).data;
  for (const k of ["unpaid_total", "overdue_total", "expenses_mtd", "expenses_by_category"]) assert.ok(!(k in d), k);
  assert.ok(d.monthly.every((m) => !("expenses" in m)));

  // A staff record with pay, linked to the staff login from the test above.
  const rStaff = (await call("GET", "/users", { token: adminToken })).data.find((u) => u.username === "r-staff");
  const made = await call("POST", "/employees", { token: adminToken, body: { full_name: "Nur Izzah", user_id: rStaff.id, start_date: "2026-01-01", pay_basis: "monthly", basic_pay: 3100, bank_account: "998877" } });
  assert.equal(made.status, 201);
  await call("PUT", `/employees/${made.data.id}`, { token: adminToken, body: { basic_pay: 3200 } });
  const list = (await call("GET", "/employees", { token: mgr })).data;
  assert.ok(list.length && list.every((e) => !("basic_pay" in e) && !("bank_account" in e)));
  const izzah = list.find((e) => e.username === "r-staff");
  const emp = (await call("GET", `/employees/${izzah.id}`, { token: mgr })).data;
  assert.ok(!/basic_pay|3100|3200/.test(JSON.stringify(emp)), "no salary in the history either");
  await call("PUT", `/employees/${izzah.id}`, { token: mgr, body: { phone: "0123", basic_pay: 9999 } });
  const after = (await call("GET", `/employees/${izzah.id}`, { token: adminToken })).data;
  assert.equal(after.phone, "0123");
  assert.equal(after.basic_pay, 3200, "a manager can't change pay");

  const sup = (await call("GET", "/supply", { token: mgr })).data;
  assert.deepEqual([sup.payments, sup.accounts], [[], []]);
  assert.ok(sup.shops.every((s) => !("owed" in s)));

  // Settings: pay and cash rules stay as they were.
  const was = (await call("GET", "/settings", { token: adminToken })).data;
  const now = (await call("PUT", "/settings", { token: mgr, body: { cash_hold_limit: 1, min_wage_monthly: 1, po_approval_limit: 750 } })).data;
  assert.equal(now.po_approval_limit, 750);
  assert.equal(now.cash_hold_limit, was.cash_hold_limit);
  assert.equal(now.min_wage_monthly, was.min_wage_monthly);
});

test("roles: a manager can't make or change manager and owner logins", async () => {
  const mgr = await login("r-manager", "pass1234");
  const users = (await call("GET", "/users", { token: mgr })).data;
  const id = (n) => users.find((u) => u.username === n).id;
  for (const role of ["admin", "manager"]) assert.equal((await call("POST", "/users", { token: mgr, body: { username: `x-${role}`, password: "pass1234", role } })).status, 403);
  assert.equal((await call("PUT", `/users/${id("r-staff")}`, { token: mgr, body: { role: "admin" } })).status, 403);
  assert.equal((await call("PUT", `/users/${id("boss")}`, { token: mgr, body: { password: "newpass123" } })).status, 403);
  assert.equal((await call("DELETE", `/users/${id("boss")}`, { token: mgr })).status, 403);
  assert.equal((await call("PUT", `/users/${id("r-staff")}`, { token: mgr, body: { role: "supervisor" } })).status, 200);
  assert.equal((await call("PUT", `/users/${id("r-staff")}`, { token: mgr, body: { role: "staff" } })).status, 200);
});

test("roles: staff see the schedule without colleagues' leave reasons, and ask for their own leave", async () => {
  const izzah = await login("r-staff", "pass1234");
  const emps = (await call("GET", "/employees", { token: adminToken })).data;
  const other = emps.find((e) => e.username !== "r-staff");
  const types = (await call("GET", "/leave-types", { token: izzah })).data;
  const ul = types.find((t) => t.code === "UL");
  const mk = (employee_id, start_date) => pool.query(
    "INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, days, status) VALUES ($1, $2, $3, $3, 1, $4)", [employee_id, ul.id, start_date, start_date === "2027-03-02" ? "approved" : "pending"]);
  await mk(other.id, "2027-03-02");
  await mk(other.id, "2027-03-03");
  const lr = await call("POST", "/me/leave", { token: izzah, body: { leave_type_id: ul.id, start_date: "2027-03-04", end_date: "2027-03-04" } });
  assert.equal(lr.status, 201);
  const w = (await call("GET", "/shifts?from=2027-03-01&to=2027-03-07", { token: izzah })).data;
  assert.equal(w.leave.length, 2, "the colleague's waiting request is not shown");
  assert.equal(w.leave.find((l) => l.employee_id === other.id).type, "On leave");
  assert.equal(w.leave.find((l) => l.employee_id !== other.id).type, ul.name);
  const me = (await call("GET", "/me", { token: izzah })).data;
  assert.ok(me.balances.length && me.shifts && me.leave.length);
  assert.deepEqual(me.attendance, []);
  assert.ok(!("bank_account" in me.employee));
});
