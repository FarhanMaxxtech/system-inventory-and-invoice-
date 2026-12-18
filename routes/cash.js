// Cash flow: cash and bank accounts, money in and out, bank-ins with proof, cash counts and
// bank balance checks. Supplier payments recorded on invoices appear in the account their
// payment method is linked to, so they are not keyed in twice.
const crypto = require("crypto");
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");

const router = express.Router();
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
const INVOICE_METHODS = ["cash", "bank_transfer", "card", "cheque", "ewallet", "other"];
const todayMY = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

// ---------- proof files (bank-in slips, statements, receipts) ----------

router.post("/cash-files", requirePerm("cash.record"), express.raw({ type: () => true, limit: 10 * 1024 * 1024 }), async (req, res) => {
  const mime = (req.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(mime)) throw new HttpError(400, "Please upload a PDF or a photo");
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "The file is empty");
  let filename = "proof";
  try {
    filename = decodeURIComponent(req.get("x-filename") || "proof").slice(0, 200);
  } catch {}
  const sha = crypto.createHash("sha256").update(req.body).digest("hex");
  const { rows } = await pool.query(
    "INSERT INTO documents (filename, mime, size, sha256, data, uploaded_by, cash) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id, filename",
    [filename, mime, req.body.length, sha, req.body, req.user.username]
  );
  res.status(201).json(rows[0]);
});

router.get("/cash-files/:id", requirePerm("cash.view"), async (req, res) => {
  // Cash proofs, and payment proofs from invoices (they show in the cash book too).
  const { rows } = await pool.query("SELECT filename, mime, data FROM documents WHERE id = $1 AND employee_id IS NULL", [idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "File not found");
  res.set("Content-Type", rows[0].mime);
  res.set("Content-Disposition", `inline; filename="${encodeURIComponent(rows[0].filename)}"`);
  res.set("Cache-Control", "private, max-age=3600");
  res.send(rows[0].data);
});

// ---------- the book ----------

// Every line that moves money in an account: entries keyed in here, plus invoice payments.
const LINES = `
  SELECT 'entry' AS source, e.id, e.account_id, e.entry_date AS date, e.direction, e.amount, e.category,
         e.description, e.reference, e.document_id, e.transfer_id, e.check_id, NULL::int AS invoice_id,
         e.verified_by, e.verified_at, e.created_by, e.created_at
  FROM cash_entries e
  UNION ALL
  SELECT 'payment', p.id, a.id, p.paid_on, CASE WHEN v.kind = 'credit_note' THEN 'in' ELSE 'out' END, p.amount, 'Supplier payment',
         COALESCE(v.supplier_name, s.name, 'Supplier') || COALESCE(' · ' || v.invoice_no, ''), p.reference, p.document_id, NULL, NULL, p.invoice_id,
         p.verified_by, p.verified_at, p.created_by, p.created_at
  FROM payments p
  JOIN invoices v ON v.id = p.invoice_id
  LEFT JOIN suppliers s ON s.id = v.supplier_id
  JOIN cash_accounts a ON p.method = ANY(a.invoice_methods) AND p.paid_on >= a.opening_date`;

// Balance of each account at the end of a day (today by default).
async function balances(db, date = todayMY()) {
  const { rows } = await db.query(
    `SELECT a.*, (a.opening_balance + COALESCE((
        SELECT sum(CASE WHEN l.direction = 'in' THEN l.amount ELSE -l.amount END)
        FROM (${LINES}) l WHERE l.account_id = a.id AND l.date <= $1), 0))::numeric(14,2) AS balance
     FROM cash_accounts a ORDER BY a.active DESC, a.kind = 'bank', a.id`,
    [date]
  );
  return rows;
}

async function accountBalance(db, accountId, date) {
  const acc = (await balances(db, date)).find((a) => a.id === accountId);
  if (!acc) throw new HttpError(404, "Account not found");
  return acc.balance;
}

async function getAccount(db, id) {
  const { rows } = await db.query("SELECT * FROM cash_accounts WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(400, "Choose an account");
  return rows[0];
}

function checkDate(acc, date) {
  if (date < acc.opening_date) throw new HttpError(400, `${acc.name} starts on ${acc.opening_date}. Enter a date on or after it, or change the start date in Accounts.`);
  if (date > todayMY()) throw new HttpError(400, "The date can't be in the future");
}

router.get("/cash/meta", requirePerm("cash.view"), async (req, res) => {
  const s = await getSettings();
  res.json({
    accounts: await balances(pool),
    in_categories: s.cash_in_categories || [],
    out_categories: s.cash_out_categories || [],
    hold_limit: Number(s.cash_hold_limit ?? 2000),
    bankin_step: Number(s.cash_bankin_step ?? 5),
    invoice_methods: INVOICE_METHODS,
  });
});

router.get("/cash/overview", requirePerm("cash.view"), async (req, res) => {
  const from = parseDate(req.query.from ? String(req.query.from) : undefined) || `${todayMY().slice(0, 7)}-01`;
  const to = parseDate(req.query.to ? String(req.query.to) : undefined) || todayMY();
  const s = await getSettings();
  const holdLimit = Number(s.cash_hold_limit ?? 2000);
  const [accounts, byCat, flags, lastBankIn, lastChecks] = await Promise.all([
    balances(pool),
    pool.query(
      `SELECT l.direction, l.category, sum(l.amount)::numeric(14,2) AS total, count(*)::int AS lines
       FROM (${LINES}) l WHERE l.date BETWEEN $1 AND $2 AND l.transfer_id IS NULL AND l.check_id IS NULL
       GROUP BY 1, 2 ORDER BY 1, 3 DESC`,
      [from, to]
    ),
    pool.query(
      `SELECT
         count(*) FILTER (WHERE l.source = 'entry' AND l.transfer_id IS NOT NULL AND l.direction = 'in' AND a.kind = 'bank' AND l.document_id IS NULL)::int AS bankins_no_proof,
         count(*) FILTER (WHERE a.kind = 'bank' AND l.verified_at IS NULL AND l.date <= $1::date - 3)::int AS bank_unchecked,
         count(*) FILTER (WHERE l.source = 'entry' AND l.transfer_id IS NULL AND l.check_id IS NULL AND l.direction = 'out' AND l.document_id IS NULL AND l.date >= $1::date - 30)::int AS out_no_proof
       FROM (${LINES}) l JOIN cash_accounts a ON a.id = l.account_id`,
      [todayMY()]
    ),
    pool.query(
      `SELECT max(e.entry_date) AS last FROM cash_entries e JOIN cash_accounts a ON a.id = e.account_id
       WHERE e.transfer_id IS NOT NULL AND e.direction = 'in' AND a.kind = 'bank'`
    ),
    pool.query(
      `SELECT DISTINCT ON (c.account_id) c.account_id, c.check_date, c.difference, c.adjusted
       FROM cash_checks c ORDER BY c.account_id, c.check_date DESC, c.id DESC`
    ),
  ]);
  const checks = Object.fromEntries(lastChecks.rows.map((c) => [c.account_id, c]));
  const active = accounts.filter((a) => a.active);
  const cashOnHand = round2(active.filter((a) => a.kind === "cash").reduce((t, a) => t + a.balance, 0));
  const inBank = round2(active.filter((a) => a.kind === "bank").reduce((t, a) => t + a.balance, 0));
  const sum = (dir) => round2(byCat.rows.filter((r) => r.direction === dir).reduce((t, r) => t + r.total, 0));
  const totalIn = sum("in");
  const totalOut = sum("out");
  res.json({
    from,
    to,
    accounts: accounts.map((a) => ({ ...a, last_check: checks[a.id] || null })),
    cash_on_hand: cashOnHand,
    in_bank: inBank,
    total: round2(cashOnHand + inBank),
    money_in: totalIn,
    money_out: totalOut,
    net: round2(totalIn - totalOut),
    by_category: byCat.rows,
    hold_limit: holdLimit,
    bankin_step: Number(s.cash_bankin_step ?? 5),
    over_limit: holdLimit > 0 && cashOnHand > holdLimit,
    last_bank_in: lastBankIn.rows[0].last,
    ...flags.rows[0],
    negative_accounts: active.filter((a) => a.balance < 0).map((a) => a.name),
  });
});

router.get("/cash/ledger", requirePerm("cash.view"), async (req, res) => {
  const accountId = Number(req.query.account_id) || null;
  const from = parseDate(req.query.from ? String(req.query.from) : undefined) || `${todayMY().slice(0, 7)}-01`;
  const to = parseDate(req.query.to ? String(req.query.to) : undefined) || todayMY();
  const params = [from, to];
  let where = "l.date BETWEEN $1 AND $2";
  if (accountId) {
    params.push(accountId);
    where += ` AND l.account_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT l.*, a.name AS account_name, a.kind AS account_kind,
       (SELECT a2.name FROM cash_entries t JOIN cash_accounts a2 ON a2.id = t.account_id
        WHERE l.source = 'entry' AND t.transfer_id = l.transfer_id AND t.id <> l.id LIMIT 1) AS other_account
     FROM (${LINES}) l JOIN cash_accounts a ON a.id = l.account_id
     WHERE ${where} ORDER BY l.date, l.created_at, l.id`,
    params
  );
  let opening = null;
  let closing = null;
  if (accountId) {
    const prev = new Date(`${from}T00:00:00Z`);
    prev.setUTCDate(prev.getUTCDate() - 1);
    opening = await accountBalance(pool, accountId, prev.toISOString().slice(0, 10));
    let run = opening;
    for (const r of rows) {
      run = round2(run + (r.direction === "in" ? r.amount : -r.amount));
      r.balance = run;
    }
    closing = run;
  }
  const money_in = round2(rows.filter((r) => r.direction === "in").reduce((t, r) => t + r.amount, 0));
  const money_out = round2(rows.filter((r) => r.direction === "out").reduce((t, r) => t + r.amount, 0));
  res.json({ from, to, account_id: accountId, opening, closing, money_in, money_out, rows });
});

// ---------- money in / out ----------

async function entryInput(db, b) {
  const acc = await getAccount(db, Number(b.account_id));
  if (!acc.active) throw new HttpError(400, "That account is switched off");
  const date = parseDate(b.entry_date, "date") || todayMY();
  checkDate(acc, date);
  const direction = b.direction === "out" ? "out" : b.direction === "in" ? "in" : null;
  if (!direction) throw new HttpError(400, "Choose money in or money out");
  const amount = parseNumber(b.amount, "amount", { required: true });
  if (!(amount > 0)) throw new HttpError(400, "Amount must be above zero");
  const category = text(b.category);
  if (!category) throw new HttpError(400, "Choose what the money is for");
  return {
    account_id: acc.id, entry_date: date, direction, amount, category,
    description: textOrNull(b.description), reference: textOrNull(b.reference), document_id: Number(b.document_id) || null,
  };
}

async function loadEntry(db, id, lock = false) {
  const { rows } = await db.query(`SELECT * FROM cash_entries WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`, [id]);
  if (!rows.length) throw new HttpError(404, "Entry not found");
  return rows[0];
}

router.post("/cash/entries", requirePerm("cash.record"), async (req, res) => {
  const row = await withTransaction(async (db) => {
    const e = await entryInput(db, req.body || {});
    const { rows } = await db.query(
      `INSERT INTO cash_entries (account_id, entry_date, direction, amount, category, description, reference, document_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [e.account_id, e.entry_date, e.direction, e.amount, e.category, e.description, e.reference, e.document_id, req.user.username]
    );
    await audit(db, req.user, "cash.entry.create", "cash_entry", rows[0].id, { ...e, document_id: undefined });
    return rows[0];
  });
  res.status(201).json(row);
});

router.put("/cash/entries/:id", requirePerm("cash.record"), async (req, res) => {
  const id = idParam(req.params.id);
  const row = await withTransaction(async (db) => {
    const cur = await loadEntry(db, id, true);
    if (cur.verified_at) throw new HttpError(400, "This line is already checked against the bank. Untick it first to change it.");
    if (cur.transfer_id || cur.check_id) throw new HttpError(400, "Bank-ins, transfers and count adjustments can't be edited. Delete and enter it again.");
    const e = await entryInput(db, { ...cur, ...req.body });
    const { rows } = await db.query(
      `UPDATE cash_entries SET account_id=$1, entry_date=$2, direction=$3, amount=$4, category=$5, description=$6, reference=$7, document_id=$8
       WHERE id = $9 RETURNING *`,
      [e.account_id, e.entry_date, e.direction, e.amount, e.category, e.description, e.reference, e.document_id, id]
    );
    await audit(db, req.user, "cash.entry.update", "cash_entry", id, {
      before: { amount: cur.amount, entry_date: cur.entry_date, category: cur.category, direction: cur.direction, account_id: cur.account_id },
      after: { amount: e.amount, entry_date: e.entry_date, category: e.category, direction: e.direction, account_id: e.account_id },
    });
    return rows[0];
  });
  res.json(row);
});

// Attach (or replace) proof on any line, even one already checked.
router.put("/cash/proof", requirePerm("cash.record"), async (req, res) => {
  const b = req.body || {};
  const id = idParam(b.id);
  const docId = Number(b.document_id) || null;
  if (!docId) throw new HttpError(400, "Upload the proof first");
  if (b.source === "payment") {
    const { rows } = await pool.query("UPDATE payments SET document_id = $1 WHERE id = $2 RETURNING invoice_id", [docId, id]);
    if (!rows.length) throw new HttpError(404, "Payment not found");
  } else {
    const cur = await loadEntry(pool, id);
    // A bank-in's proof belongs to both halves.
    if (cur.transfer_id) await pool.query("UPDATE cash_entries SET document_id = $1 WHERE transfer_id = $2", [docId, cur.transfer_id]);
    else await pool.query("UPDATE cash_entries SET document_id = $1 WHERE id = $2", [docId, id]);
  }
  await audit(null, req.user, "cash.proof", b.source === "payment" ? "payment" : "cash_entry", id, { document_id: docId });
  res.json({ ok: true });
});

router.delete("/cash/entries/:id", requirePerm("cash.record"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const cur = await loadEntry(db, id, true);
    const group = cur.transfer_id
      ? (await db.query("SELECT * FROM cash_entries WHERE transfer_id = $1 FOR UPDATE", [cur.transfer_id])).rows
      : [cur];
    if (group.some((g) => g.verified_at)) throw new HttpError(400, "This line is already checked against the bank. Untick it first to delete it.");
    if (cur.check_id) await db.query("UPDATE cash_checks SET adjusted = false WHERE id = $1", [cur.check_id]);
    await db.query("DELETE FROM cash_entries WHERE id = ANY($1)", [group.map((g) => g.id)]);
    await audit(db, req.user, "cash.entry.delete", "cash_entry", id, group.map((g) => ({ account_id: g.account_id, date: g.entry_date, direction: g.direction, amount: g.amount, category: g.category })));
  });
  res.status(204).end();
});

// ---------- bank-ins and transfers ----------

router.post("/cash/transfers", requirePerm("cash.record"), async (req, res) => {
  const b = req.body || {};
  const result = await withTransaction(async (db) => {
    const fromAcc = await getAccount(db, Number(b.from_account_id));
    const toAcc = await getAccount(db, Number(b.to_account_id));
    if (fromAcc.id === toAcc.id) throw new HttpError(400, "Choose two different accounts");
    if (!fromAcc.active || !toAcc.active) throw new HttpError(400, "One of the accounts is switched off");
    const date = parseDate(b.entry_date, "date") || todayMY();
    checkDate(fromAcc, date);
    checkDate(toAcc, date);
    const amount = parseNumber(b.amount, "amount", { required: true });
    if (!(amount > 0)) throw new HttpError(400, "Amount must be above zero");
    const available = await accountBalance(db, fromAcc.id, date);
    if (fromAcc.kind === "cash" && amount > available + 0.005) {
      throw new HttpError(400, `${fromAcc.name} only has RM ${available.toFixed(2)} on ${date}. Record the day's cash sales first.`);
    }
    const category = fromAcc.kind === "cash" && toAcc.kind === "bank" ? "Bank in" : fromAcc.kind === "bank" && toAcc.kind === "cash" ? "Cash withdrawal" : "Transfer";
    // Note what stays behind in the drawer: the float, plus anything carried to the next bank-in.
    let description = textOrNull(b.description);
    if (fromAcc.kind === "cash") {
      const carry = round2(available - amount - Number(fromAcc.float_amount || 0));
      const parts = [];
      if (Number(fromAcc.float_amount) > 0) parts.push(`float RM ${Number(fromAcc.float_amount).toFixed(2)} kept`);
      if (carry > 0.005) parts.push(`RM ${carry.toFixed(2)} carried to next bank-in`);
      else if (carry < -0.005) parts.push(`float short by RM ${(-carry).toFixed(2)}`);
      if (parts.length) description = [description, parts.join(", ")].filter(Boolean).join(" · ");
    }
    const reference = textOrNull(b.reference);
    const docId = Number(b.document_id) || null;
    const ins = (accId, dir) =>
      db.query(
        `INSERT INTO cash_entries (account_id, entry_date, direction, amount, category, description, reference, document_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [accId, date, dir, amount, category, description, reference, docId, req.user.username]
      );
    const out = (await ins(fromAcc.id, "out")).rows[0].id;
    const inn = (await ins(toAcc.id, "in")).rows[0].id;
    await db.query("UPDATE cash_entries SET transfer_id = $1 WHERE id IN ($1, $2)", [out, inn]);
    await audit(db, req.user, "cash.transfer", "cash_entry", out, { category, from: fromAcc.name, to: toAcc.name, amount, date, reference, proof: !!docId });
    return { id: out, category };
  });
  res.status(201).json(result);
});

// ---------- checked against the bank statement ----------

router.post("/cash/verify", requirePerm("cash.verify"), async (req, res) => {
  const b = req.body || {};
  const id = idParam(b.id);
  const on = b.verified !== false;
  const vals = on ? [req.user.username, new Date()] : [null, null];
  if (b.source === "payment") {
    const { rowCount } = await pool.query("UPDATE payments SET verified_by = $1, verified_at = $2 WHERE id = $3", [...vals, id]);
    if (!rowCount) throw new HttpError(404, "Payment not found");
  } else {
    const cur = await loadEntry(pool, id);
    await pool.query("UPDATE cash_entries SET verified_by = $1, verified_at = $2 WHERE id = $3", [...vals, cur.id]);
  }
  await audit(null, req.user, on ? "cash.verify" : "cash.unverify", b.source === "payment" ? "payment" : "cash_entry", id);
  res.json({ ok: true });
});

// ---------- cash counts and bank balance checks ----------

router.get("/cash/checks", requirePerm("cash.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.*, a.name AS account_name, a.kind AS account_kind FROM cash_checks c JOIN cash_accounts a ON a.id = c.account_id
     ORDER BY c.check_date DESC, c.id DESC LIMIT 300`
  );
  res.json(rows);
});

router.get("/cash/expected", requirePerm("cash.view"), async (req, res) => {
  const accountId = Number(req.query.account_id);
  const date = parseDate(req.query.date ? String(req.query.date) : undefined) || todayMY();
  res.json({ expected: await accountBalance(pool, accountId, date) });
});

router.post("/cash/checks", requirePerm("cash.record"), async (req, res) => {
  const b = req.body || {};
  const row = await withTransaction(async (db) => {
    const acc = await getAccount(db, Number(b.account_id));
    const date = parseDate(b.check_date, "date") || todayMY();
    checkDate(acc, date);
    const counted = parseNumber(b.counted, acc.kind === "cash" ? "cash counted" : "statement balance", { required: true, allowNegative: acc.kind === "bank" });
    const expected = await accountBalance(db, acc.id, date);
    const difference = round2(counted - expected);
    const adjust = !!b.adjust && Math.abs(difference) >= 0.005;
    if (adjust && !can(req.user.role, "cash.verify")) throw new HttpError(403, "Only the owner or finance can book a difference");
    const { rows } = await db.query(
      `INSERT INTO cash_checks (account_id, check_date, counted, expected, difference, adjusted, note, document_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [acc.id, date, counted, expected, difference, adjust, textOrNull(b.note), Number(b.document_id) || null, req.user.username]
    );
    if (adjust) {
      // Book the difference so the book matches what was counted.
      await db.query(
        `INSERT INTO cash_entries (account_id, entry_date, direction, amount, category, description, check_id, document_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [acc.id, date, difference > 0 ? "in" : "out", Math.abs(difference), acc.kind === "cash" ? (difference > 0 ? "Cash over" : "Cash short") : "Bank difference",
          textOrNull(b.note) || "Adjustment from balance check", rows[0].id, Number(b.document_id) || null, req.user.username]
      );
    }
    await audit(db, req.user, "cash.check", "cash_check", rows[0].id, { account: acc.name, date, counted, expected, difference, adjusted: adjust });
    return rows[0];
  });
  res.status(201).json(row);
});

router.delete("/cash/checks/:id", requirePerm("cash.accounts"), async (req, res) => {
  const id = idParam(req.params.id);
  await withTransaction(async (db) => {
    const { rows } = await db.query("DELETE FROM cash_checks WHERE id = $1 RETURNING *", [id]);
    if (!rows.length) throw new HttpError(404, "Check not found");
    await db.query("DELETE FROM cash_entries WHERE check_id = $1", [id]);
    await audit(db, req.user, "cash.check.delete", "cash_check", id, rows[0]);
  });
  res.status(204).end();
});

// ---------- accounts ----------

function accountInput(b) {
  const a = {
    name: b.name === undefined ? undefined : text(b.name),
    kind: b.kind === undefined ? undefined : b.kind === "bank" ? "bank" : "cash",
    bank_name: b.bank_name === undefined ? undefined : textOrNull(b.bank_name),
    account_no: b.account_no === undefined ? undefined : textOrNull(b.account_no),
    opening_balance: parseNumber(b.opening_balance, "opening balance", { allowNegative: true }),
    opening_date: parseDate(b.opening_date, "start date") || undefined,
    float_amount: parseNumber(b.float_amount, "float"),
    invoice_methods: b.invoice_methods === undefined ? undefined : [].concat(b.invoice_methods).filter((m) => INVOICE_METHODS.includes(m)),
    active: b.active === undefined ? undefined : !!b.active,
  };
  for (const k of Object.keys(a)) if (a[k] === undefined) delete a[k];
  if (a.name === "") throw new HttpError(400, "Name is required");
  return a;
}

async function saveAccount(db, req, id, a) {
  // A payment method can only land in one account.
  if (a.invoice_methods?.length) {
    await db.query("UPDATE cash_accounts SET invoice_methods = ARRAY(SELECT unnest(invoice_methods) EXCEPT SELECT unnest($1::text[])) WHERE id <> $2", [a.invoice_methods, id || 0]);
  }
  const keys = Object.keys(a);
  try {
    if (id) {
      if (!keys.length) return;
      await db.query(`UPDATE cash_accounts SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`, [...keys.map((k) => a[k]), id]);
      return id;
    }
    const { rows } = await db.query(
      `INSERT INTO cash_accounts (${keys.join(", ")}, created_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, $${keys.length + 1}) RETURNING id`,
      [...keys.map((k) => a[k]), req.user.username]
    );
    return rows[0].id;
  } catch (err) {
    if (err.code === "23505") throw new HttpError(400, "An account with that name already exists");
    throw err;
  }
}

router.post("/cash/accounts", requirePerm("cash.accounts"), async (req, res) => {
  const a = accountInput(req.body || {});
  if (!a.name) throw new HttpError(400, "Name is required");
  const id = await withTransaction(async (db) => {
    const newId = await saveAccount(db, req, null, a);
    await audit(db, req.user, "cash.account.create", "cash_account", newId, a);
    return newId;
  });
  res.status(201).json((await balances(pool)).find((x) => x.id === id));
});

router.put("/cash/accounts/:id", requirePerm("cash.accounts"), async (req, res) => {
  const id = idParam(req.params.id);
  const a = accountInput(req.body || {});
  await withTransaction(async (db) => {
    const cur = await getAccount(db, id);
    if (a.opening_date && a.opening_date > cur.opening_date) {
      const { rows } = await db.query("SELECT count(*)::int AS n FROM cash_entries WHERE account_id = $1 AND entry_date < $2", [id, a.opening_date]);
      if (rows[0].n) throw new HttpError(400, `${rows[0].n} entries are dated before ${a.opening_date}. Pick an earlier start date.`);
    }
    await saveAccount(db, req, id, a);
    await audit(db, req.user, "cash.account.update", "cash_account", id, {
      before: { name: cur.name, opening_balance: cur.opening_balance, opening_date: cur.opening_date, invoice_methods: cur.invoice_methods, active: cur.active },
      after: a,
    });
  });
  res.json((await balances(pool)).find((x) => x.id === id));
});

// Numbers for the dashboard's "Needs attention" tiles.
async function cashAlerts() {
  const s = await getSettings();
  const holdLimit = Number(s.cash_hold_limit ?? 2000);
  const accounts = (await balances(pool)).filter((a) => a.active);
  const cashOnHand = round2(accounts.filter((a) => a.kind === "cash").reduce((t, a) => t + a.balance, 0));
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM cash_entries e JOIN cash_accounts a ON a.id = e.account_id
     WHERE e.transfer_id IS NOT NULL AND e.direction = 'in' AND a.kind = 'bank' AND e.document_id IS NULL`
  );
  return {
    cash_accounts: accounts.length,
    cash_on_hand: cashOnHand,
    cash_over_limit: holdLimit > 0 && cashOnHand > holdLimit,
    cash_hold_limit: holdLimit,
    bankins_no_proof: rows[0].n,
  };
}

module.exports = router;
module.exports.cashAlerts = cashAlerts;
