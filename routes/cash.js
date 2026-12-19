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
         e.description, e.reference, e.document_id, e.transfer_id, e.check_id, e.carried, NULL::int AS invoice_id,
         e.verified_by, e.verified_at, e.created_by, e.created_at
  FROM cash_entries e
  UNION ALL
  SELECT 'payment', p.id, a.id, p.paid_on, CASE WHEN v.kind = 'credit_note' THEN 'in' ELSE 'out' END, p.amount, 'Supplier payment',
         COALESCE(v.supplier_name, s.name, 'Supplier') || COALESCE(' · ' || v.invoice_no, ''), p.reference, p.document_id, NULL, NULL, NULL, p.invoice_id,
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
    bankin_step: Number(s.cash_bankin_step ?? 10),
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
    bankin_step: Number(s.cash_bankin_step ?? 10),
    over_limit: holdLimit > 0 && cashOnHand > holdLimit,
    last_bank_in: lastBankIn.rows[0].last,
    ...flags.rows[0],
    negative_accounts: active.filter((a) => a.balance < 0).map((a) => a.name),
  });
});

async function ledger(db, { accountId, from, to }) {
  const params = [from, to];
  let where = "l.date BETWEEN $1 AND $2";
  if (accountId) {
    params.push(accountId);
    where += ` AND l.account_id = $${params.length}`;
  }
  const { rows } = await db.query(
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
    opening = await accountBalance(db, accountId, prev.toISOString().slice(0, 10));
    let run = opening;
    for (const r of rows) {
      run = round2(run + (r.direction === "in" ? r.amount : -r.amount));
      r.balance = run;
    }
    closing = run;
  }
  const money_in = round2(rows.filter((r) => r.direction === "in").reduce((t, r) => t + r.amount, 0));
  const money_out = round2(rows.filter((r) => r.direction === "out").reduce((t, r) => t + r.amount, 0));
  return { from, to, account_id: accountId, opening, closing, money_in, money_out, rows };
}

const rangeOf = (q) => ({
  from: parseDate(q.from ? String(q.from) : undefined) || `${todayMY().slice(0, 7)}-01`,
  to: parseDate(q.to ? String(q.to) : undefined) || todayMY(),
});

router.get("/cash/ledger", requirePerm("cash.view"), async (req, res) => {
  res.json(await ledger(pool, { accountId: Number(req.query.account_id) || null, ...rangeOf(req.query) }));
});

// ---------- monthly reports (Excel) ----------

function monthOf(q) {
  const m = /^\d{4}-\d{2}$/.test(String(q.month || "")) ? String(q.month) : todayMY().slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  return { month: m, from: `${m}-01`, to: last };
}

// A plain one-sheet workbook with the company title, a green header row and set column widths.
async function simpleReport(res, { title, period, file, columns, rows, total }) {
  const ExcelJS = require("exceljs");
  const s = await getSettings();
  const green = "FF29683A";
  const thin = { style: "thin", color: { argb: "FFD9D9DE" } };
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(title.slice(0, 31), { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
  ws.columns = columns.map((c) => ({ width: c.width }));
  const n = columns.length;
  ws.mergeCells(1, 1, 1, n);
  ws.getCell(1, 1).value = `${s.company_name || "Cheevit Cheeva"} · ${title}`;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: green } };
  ws.getRow(1).height = 22;
  ws.mergeCells(2, 1, 2, n);
  ws.getCell(2, 1).value = `${period}${s.legal_name ? "  ·  " + s.legal_name : ""}`;
  ws.getCell(2, 1).font = { size: 10, color: { argb: "FF71717A" } };
  const head = ws.getRow(4);
  head.values = columns.map((c) => c.label);
  head.height = 30;
  head.eachCell((c) => {
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: green } };
    c.alignment = { vertical: "middle", horizontal: columns[c.col - 1].align || "left", wrapText: true };
  });
  const MONEY = '#,##0.00;[Red]-#,##0.00;"-"';
  const fmt = (row) =>
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      if (c.money) cell.numFmt = MONEY;
      if (c.date) cell.numFmt = "d mmm yyyy (ddd)";
      cell.alignment = { horizontal: c.align || "left", vertical: "middle" };
      cell.border = { bottom: thin };
    });
  for (const r of rows) {
    const row = ws.addRow(r.values);
    fmt(row);
    if (r.style) r.style(row);
  }
  if (total) {
    const t = ws.addRow(total);
    fmt(t);
    t.height = 22;
    t.eachCell({ includeEmpty: true }, (c) => {
      c.font = { bold: true, size: 12, color: { argb: green } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7F1EA" } };
      c.border = { top: { style: "thin", color: { argb: green } }, bottom: { style: "thin", color: { argb: green } } };
    });
  }
  ws.pageSetup = { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("Content-Disposition", `attachment; filename="${file}"`);
  await wb.xlsx.write(res);
  res.end();
}
const monthName = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const utcDate = (d) => new Date(`${d}T00:00:00Z`);

// Cash sales, day by day for one month: every day of the month, with the month's total at the bottom.
router.get("/cash/report/sales.xlsx", requirePerm("cash.view"), async (req, res) => {
  const { month, from, to } = monthOf(req.query);
  const { rows } = await pool.query(
    `SELECT e.entry_date AS date, sum(e.amount)::numeric(14,2) AS total
     FROM cash_entries e JOIN cash_accounts a ON a.id = e.account_id
     WHERE a.kind = 'cash' AND e.direction = 'in' AND e.transfer_id IS NULL AND e.check_id IS NULL
       AND e.category = 'Cash sales' AND e.entry_date BETWEEN $1 AND $2
     GROUP BY 1`,
    [from, to]
  );
  const byDay = Object.fromEntries(rows.map((r) => [r.date, r.total]));
  const days = [];
  for (let d = utcDate(from); d <= utcDate(to); d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10);
    days.push({ values: [new Date(d), byDay[key] ?? null] });
  }
  const sum = round2(rows.reduce((t, r) => t + r.total, 0));
  await simpleReport(res, {
    title: "Cash sales",
    period: monthName(month),
    file: `Cash sales ${month}.xlsx`,
    columns: [{ label: "Date", width: 24, date: true }, { label: "Cash sales (RM)", width: 20, money: true, align: "right" }],
    rows: days,
    total: [`Total for ${monthName(month)}`, sum],
  });
});

// Bank-ins for one month: amount, slip or not, who banked it, and the cash left to bank next time.
router.get("/cash/report/bankins.xlsx", requirePerm("cash.view"), async (req, res) => {
  const { month, from, to } = monthOf(req.query);
  const { rows } = await pool.query(
    `SELECT e.entry_date AS date, e.amount, e.document_id, e.created_by, e.carried,
            (SELECT a2.name FROM cash_entries t JOIN cash_accounts a2 ON a2.id = t.account_id WHERE t.transfer_id = e.transfer_id AND t.id <> e.id LIMIT 1) AS to_name
     FROM cash_entries e JOIN cash_accounts a ON a.id = e.account_id
     WHERE a.kind = 'cash' AND e.transfer_id IS NOT NULL AND e.direction = 'out' AND e.entry_date BETWEEN $1 AND $2
     ORDER BY e.entry_date, e.id`,
    [from, to]
  );
  const total = round2(rows.reduce((t, r) => t + r.amount, 0));
  const last = rows.length ? rows[rows.length - 1].carried : null;
  await simpleReport(res, {
    title: "Bank-ins",
    period: monthName(month),
    file: `Bank-ins ${month}.xlsx`,
    columns: [
      { label: "Date", width: 22, date: true },
      { label: "Amount banked (RM)", width: 18, money: true, align: "right" },
      { label: "Slip", width: 8, align: "center" },
      { label: "Banked in by", width: 16 },
      { label: "Balance left to bank next time (RM)", width: 24, money: true, align: "right" },
    ],
    rows: rows.map((r) => ({
      values: [utcDate(r.date), r.amount, r.document_id ? "Yes" : "No", r.created_by || "", r.carried],
      style: (row) => {
        row.getCell(3).font = r.document_id ? { color: { argb: "FF15803D" }, bold: true } : { color: { argb: "FFB91C1C" }, bold: true };
      },
    })),
    total: ["Total", total, "", "", last],
  });
});

// Excel download: a summary sheet, then one sheet per account with its running balance.
router.get("/cash/export.xlsx", requirePerm("cash.view"), async (req, res) => {
  const ExcelJS = require("exceljs");
  const { from, to } = rangeOf(req.query);
  const only = Number(req.query.account_id) || null;
  const s = await getSettings();
  const accounts = (await balances(pool)).filter((a) => (only ? a.id === only : a.active));
  const books = [];
  for (const a of accounts) books.push({ a, l: await ledger(pool, { accountId: a.id, from, to }) });

  const nice = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const asDate = (d) => new Date(`${d}T00:00:00Z`);
  const MONEY = '#,##0.00;[Red]-#,##0.00;"-"';
  const company = s.company_name || "Cheevit Cheeva";
  const period = `${nice(from)} to ${nice(to)}`;
  const green = "FF29683A";
  const thin = { style: "thin", color: { argb: "FFD9D9DE" } };
  const wb = new ExcelJS.Workbook();
  wb.creator = company;

  const titleRows = (ws, title, cols) => {
    ws.mergeCells(1, 1, 1, cols);
    ws.getCell(1, 1).value = `${company} · ${title}`;
    ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: green } };
    ws.mergeCells(2, 1, 2, cols);
    ws.getCell(2, 1).value = `${period}${s.legal_name ? "  ·  " + s.legal_name : ""}`;
    ws.getCell(2, 1).font = { size: 10, color: { argb: "FF71717A" } };
    ws.getRow(1).height = 22;
  };
  const header = (row, firstNum, count = 4) => {
    row.eachCell((c) => {
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: green } };
      c.alignment = { vertical: "middle", horizontal: c.col >= firstNum && c.col < firstNum + count ? "right" : "left", wrapText: true };
    });
    row.height = 32;
  };
  const boldRow = (row, fill = "FFF4F4F5") =>
    row.eachCell({ includeEmpty: true }, (c) => {
      c.font = { bold: true };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
      c.border = { top: thin, bottom: thin };
    });

  // Summary: a plain statement per account (start, + in, − out, = now), then the drawer split into
  // float and cash not yet banked, then the total money the business has.
  const sum = wb.addWorksheet("Summary", { views: [{ showGridLines: false }] });
  sum.columns = [{ width: 46 }, { width: 20 }];
  titleRows(sum, "Cash flow summary", 2);
  sum.pageSetup = { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  const pick = (l, f) => round2(l.rows.filter(f).reduce((t, r) => t + r.amount, 0));
  const line = (label, value, { bold = false, sign = "", fill, color, indent = 0 } = {}) => {
    const r = sum.addRow([label, value]);
    r.getCell(1).alignment = { indent };
    r.getCell(2).numFmt = sign === "-" ? '"− "#,##0.00;"− "#,##0.00;"-"' : sign === "+" ? '"+ "#,##0.00;"− "#,##0.00;"-"' : MONEY;
    r.getCell(2).alignment = { horizontal: "right" };
    r.eachCell({ includeEmpty: true }, (c) => {
      c.font = { name: "Calibri", size: bold ? 12 : 11, bold, color: color ? { argb: color } : undefined };
      c.border = { bottom: thin };
      if (fill) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
    });
    return r;
  };
  const heading = (text) => {
    sum.addRow([]);
    const r = sum.addRow([text, "RM"]);
    header(r, 2);
    r.height = 22;
  };
  let notBanked = 0;
  let floatTotal = 0;
  for (const { a, l } of books) {
    heading(a.kind === "cash" ? `💵 ${a.name}` : `🏦 ${a.name}`);
    line(`Balance on ${nice(from)}`, l.opening, { indent: 1 });
    if (a.kind === "cash") {
      line("Sales & other money in", pick(l, (r) => r.direction === "in" && !r.transfer_id), { sign: "+", indent: 1 });
      line("Spent from the drawer", pick(l, (r) => r.direction === "out" && !r.transfer_id), { sign: "-", indent: 1 });
      line("Banked in", pick(l, (r) => r.direction === "out" && r.transfer_id), { sign: "-", indent: 1 });
      line(`Cash in the drawer on ${nice(to)}`, l.closing, { bold: true, fill: "FFF4F4F5" });
      const fl = Math.min(Number(a.float_amount || 0), Math.max(0, l.closing));
      const nb = round2(l.closing - fl);
      floatTotal += fl;
      notBanked += nb;
      line("of which float (stays in the drawer)", fl, { indent: 2, color: "FF52525B" });
      line("of which NOT YET BANKED", nb, { indent: 2, bold: true, color: "FFB45309", fill: "FFFFF7ED" });
    } else {
      line("Banked in from the drawer", pick(l, (r) => r.direction === "in" && r.transfer_id), { sign: "+", indent: 1 });
      line("Other money in (card, QR, delivery apps…)", pick(l, (r) => r.direction === "in" && !r.transfer_id), { sign: "+", indent: 1 });
      line("Paid out from the bank", pick(l, (r) => r.direction === "out"), { sign: "-", indent: 1 });
      line(`Bank balance on ${nice(to)}`, l.closing, { bold: true, fill: "FFF4F4F5" });
    }
  }
  const cashTotal = round2(books.filter((b) => b.a.kind === "cash").reduce((t, b) => t + b.l.closing, 0));
  const bankTotal = round2(books.filter((b) => b.a.kind === "bank").reduce((t, b) => t + b.l.closing, 0));
  heading(`All money on ${nice(to)}`);
  line("In the bank", bankTotal, { indent: 1 });
  line("Float in the drawer", round2(floatTotal), { indent: 1 });
  line("Cash not yet banked", round2(notBanked), { indent: 1, bold: true, color: "FFB45309" });
  line("Total", round2(cashTotal + bankTotal), { bold: true, fill: "FFE7F1EA", color: green });

  // Bank-ins: what was banked, what was left for next time, and whether the slip is there.
  const bankIns = books.filter((b) => b.a.kind === "cash").flatMap((b) => b.l.rows.filter((r) => r.transfer_id && r.direction === "out").map((r) => ({ ...r, from: b.a.name })));
  if (bankIns.length) {
    const ws = wb.addWorksheet("Bank-ins", { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
    ws.columns = [{ width: 14 }, { width: 18 }, { width: 18 }, { width: 18 }, { width: 22 }, { width: 10 }, { width: 14 }];
    titleRows(ws, "Bank-ins", 7);
    ws.getRow(4).values = ["Date", "From", "To", "Banked in (RM)", "Not yet banked after (RM)", "Slip", "Entered by"];
    header(ws.getRow(4), 4, 2);
    for (const r of bankIns) {
      const row = ws.addRow([asDate(r.date), r.from, r.other_account || "", r.amount, r.carried, r.document_id ? "Yes" : "No", r.created_by || ""]);
      row.getCell(1).numFmt = "d mmm yyyy";
      row.getCell(1).alignment = { horizontal: "left" };
      [4, 5].forEach((c) => (row.getCell(c).numFmt = MONEY));
      row.getCell(6).alignment = { horizontal: "center" };
      if (!r.document_id) row.getCell(6).font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFB91C1C" } };
      row.eachCell({ includeEmpty: true }, (c) => (c.border = { bottom: thin }));
    }
    const t = ws.addRow(["", "Total banked", "", round2(bankIns.reduce((x, r) => x + r.amount, 0))]);
    t.getCell(4).numFmt = MONEY;
    boldRow(t);
    ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  }

  // One sheet per account
  const used = new Set(["summary", "bank-ins"]);
  for (const { a, l } of books) {
    let name = a.name.replace(/[\\/?*\[\]:]/g, " ").slice(0, 28) || "Account";
    while (used.has(name.toLowerCase())) name += "_";
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
    ws.columns = [{ width: 14 }, { width: 24 }, { width: 44 }, { width: 14 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 18 }, { width: 8 }, { width: 14 }];
    titleRows(ws, `${a.name} (${a.kind === "cash" ? "cash" : "bank"})`, 10);
    ws.getRow(4).values = ["Date", "Type", "Note", "Reference", "Money in (RM)", "Money out (RM)", "Balance (RM)", "Not yet banked after (RM)", "Slip", "Entered by"];
    header(ws.getRow(4), 5);
    const open = ws.addRow([asDate(from), "Start balance", "", "", null, null, l.opening]);
    open.getCell(1).numFmt = "d mmm yyyy";
    open.getCell(7).numFmt = MONEY;
    open.eachCell({ includeEmpty: true }, (c) => (c.font = { italic: true, color: { argb: "FF52525B" } }));
    open.getCell(1).alignment = { horizontal: "left" };
    for (const r of l.rows) {
      const note = [r.description, r.other_account ? `${r.direction === "out" ? "to" : "from"} ${r.other_account}` : ""].filter(Boolean).join(" · ");
      const row = ws.addRow([asDate(r.date), r.category, note, r.reference || "", r.direction === "in" ? r.amount : null, r.direction === "out" ? r.amount : null, r.balance,
        r.transfer_id && r.direction === "out" && r.carried != null ? r.carried : null,
        r.document_id ? "Yes" : r.check_id || r.invoice_id || (r.direction === "in" && !r.transfer_id) ? "" : "No", r.created_by || ""]);
      row.getCell(1).numFmt = "d mmm yyyy";
      [5, 6, 7, 8].forEach((c) => (row.getCell(c).numFmt = MONEY));
      row.getCell(3).alignment = { wrapText: true, vertical: "top" };
      row.eachCell({ includeEmpty: true }, (c) => {
        c.border = { bottom: thin };
        if (c.col !== 3) c.alignment = { vertical: "top", horizontal: c.col >= 5 && c.col <= 8 ? "right" : c.col === 9 ? "center" : "left" };
      });
      if (r.direction === "in") row.getCell(5).font = { name: "Calibri", size: 11, color: { argb: "FF15803D" } };
      if (row.getCell(8).value) row.getCell(8).font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFB45309" } };
      if (row.getCell(9).value === "No") row.getCell(9).font = { color: { argb: "FFB91C1C" }, bold: true };
    }
    const t = ws.addRow(["", "Total / end balance", "", "", l.money_in, l.money_out, l.closing]);
    [5, 6, 7].forEach((c) => (t.getCell(c).numFmt = MONEY));
    boldRow(t);
    ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  }

  const file = `Cash flow ${from} to ${to}.xlsx`;
  res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("Content-Disposition", `attachment; filename="${file}"`);
  await wb.xlsx.write(res);
  res.end();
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
    let carried = null;
    if (fromAcc.kind === "cash") {
      const carry = round2(available - amount - Number(fromAcc.float_amount || 0));
      carried = Math.max(0, carry);
      const parts = [];
      if (Number(fromAcc.float_amount) > 0) parts.push(`float RM ${Number(fromAcc.float_amount).toFixed(2)} kept`);
      if (carry < -0.005) parts.push(`float short by RM ${(-carry).toFixed(2)}`);
      if (parts.length) description = [description, parts.join(", ")].filter(Boolean).join(" · ");
    }
    const reference = textOrNull(b.reference);
    const docId = Number(b.document_id) || null;
    const ins = (accId, dir) =>
      db.query(
        `INSERT INTO cash_entries (account_id, entry_date, direction, amount, category, description, reference, document_id, created_by, carried)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [accId, date, dir, amount, category, description, reference, docId, req.user.username, carried]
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
