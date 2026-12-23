// Payroll runs, payslips, statutory tables, payroll exports and reports.
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseDate, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");
const P = require("../lib/payroll");

const router = express.Router();
const KINDS = ["epf", "socso", "eis", "pcb", "overtime"];

// ---------- statutory tables ----------

router.get("/statutory-tables", async (req, res) => {
  if (!can(req.user.role, "payroll.view") && !can(req.user.role, "statutory.edit")) throw new HttpError(403, "You don't have access to this");
  const { rows } = await pool.query("SELECT * FROM statutory_tables ORDER BY kind, effective_from DESC, id DESC");
  const today = new Date().toISOString().slice(0, 10);
  const current = await P.tablesOn(pool, today);
  res.json(rows.map((r) => ({ ...r, in_force: current[r.kind]?._id === r.id })));
});

// Changing a table always adds a new dated version, so old payrolls keep the rules they were run with.
router.post("/statutory-tables", requirePerm("statutory.edit"), async (req, res) => {
  const b = req.body || {};
  if (!KINDS.includes(b.kind)) throw new HttpError(400, "Unknown table");
  const from = parseDate(b.effective_from, "start date");
  if (!from) throw new HttpError(400, "Choose the date these rates start");
  let data = b.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      throw new HttpError(400, "The table isn't valid. Check commas and brackets.");
    }
  }
  if (!data || typeof data !== "object") throw new HttpError(400, "The table is empty");
  const need = { epf: ["categories"], socso: ["ceiling", "categories"], eis: ["ceiling", "employee_pct", "employer_pct"], pcb: ["brackets", "individual_relief"], overtime: ["normal_day", "rest_day", "public_holiday"] }[b.kind];
  const missing = need.filter((k) => data[k] == null);
  if (missing.length) throw new HttpError(400, `The table is missing: ${missing.join(", ")}`);
  const { rows } = await pool.query(
    `INSERT INTO statutory_tables (kind, effective_from, data, source, reviewed_on, approved_by, note)
     VALUES ($1, $2, $3, $4, COALESCE($5::date, current_date), $6, $7) RETURNING *`,
    [b.kind, from, JSON.stringify(data), textOrNull(b.source), parseDate(b.reviewed_on, "review date") || null, req.user.username, textOrNull(b.note)]
  );
  await audit(null, req.user, "statutory.update", "statutory_table", rows[0].id, { kind: b.kind, effective_from: from, source: b.source });
  res.status(201).json(rows[0]);
});

// ---------- building a payslip ----------

const periodRange = (period) => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period || "")) throw new HttpError(400, "Choose the month (YYYY-MM)");
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${period}-01`, end: `${period}-${String(last).padStart(2, "0")}`, days: last, year: y, month: m };
};
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000) + 1;

const SNAPSHOT = ["emp_no", "full_name", "ic_no", "job_title", "department", "outlet", "citizenship", "dob", "pay_basis", "basic_pay", "bank_name",
  "bank_account", "epf_no", "socso_no", "tax_no", "employment_type", "start_date", "end_date", "tax_marital", "tax_children", "tax_resident"];

/** Earnings from pay basis, attendance, leave and fixed allowances. */
async function autoLines(db, emp, range, tables, runId) {
  const ot = tables.overtime;
  const r = P.rates(emp, ot);
  const lines = [];
  const add = (code, amount, detail, extra = {}) => {
    if (!amount) return;
    lines.push({ code, label: extra.label || P.LINE_TYPES[code].label, type: P.LINE_TYPES[code].type, amount: round2(amount), detail, auto: true, ...extra });
  };
  const { rows: att } = await db.query(
    `SELECT * FROM attendance WHERE employee_id = $1 AND day BETWEEN $2 AND $3 AND status = 'approved'
       AND (payroll_run_id IS NULL OR payroll_run_id = $4) ORDER BY day`,
    [emp.id, range.start, range.end, runId]
  );
  if (emp.pay_basis === "monthly") {
    const from = emp.start_date && emp.start_date > range.start ? emp.start_date : range.start;
    const to = emp.end_date && emp.end_date < range.end ? emp.end_date : range.end;
    const days = Math.max(0, dayDiff(from, to));
    if (days >= range.days) add("basic", emp.basic_pay, `Monthly salary RM${emp.basic_pay}`);
    else add("basic", (emp.basic_pay * days) / range.days, `RM${emp.basic_pay} × ${days}/${range.days} days employed this month`);
  } else {
    const normal = att.filter((a) => a.day_type === "normal" && Number(a.worked_hours) > 0);
    if (emp.pay_basis === "daily") add("basic", normal.length * emp.basic_pay, `${normal.length} day(s) worked × RM${emp.basic_pay}`);
    else {
      const hrs = round2(normal.reduce((s, a) => s + Math.min(Number(a.worked_hours), Number(emp.normal_hours_per_day) || 8), 0));
      add("basic", hrs * emp.basic_pay, `${hrs} normal hour(s) × RM${emp.basic_pay}`);
    }
  }
  const sums = { overtime: [0, 0], rest_day: [0, 0, 0], public_holiday: [0, 0, 0] };
  for (const a of att) {
    const o = P.overtimePay(a, emp, ot);
    const key = a.day_type === "normal" ? "overtime" : a.day_type;
    sums[key][0] += o.pay;
    sums[key][1] += o.ot_hours;
    if (key !== "overtime") sums[key][2] += o.days;
  }
  const hr = round2(r.hourly);
  add("overtime", sums.overtime[0], `${round2(sums.overtime[1])} hour(s) × RM${hr} × ${ot.normal_day}`, { hours: round2(sums.overtime[1]) });
  add("rest_day", sums.rest_day[0], `${sums.rest_day[2]} rest day(s) at ${ot.rest_day_within_hours} day's pay${sums.rest_day[1] ? ` + ${round2(sums.rest_day[1])} extra hour(s) × ${ot.rest_day}` : ""}`, { hours: round2(sums.rest_day[1]) });
  add("public_holiday", sums.public_holiday[0], `${sums.public_holiday[2]} holiday(s) at ${ot.public_holiday_within_hours} days' pay${sums.public_holiday[1] ? ` + ${round2(sums.public_holiday[1])} extra hour(s) × ${ot.public_holiday}` : ""}`, { hours: round2(sums.public_holiday[1]) });
  if (emp.pay_basis === "monthly") {
    const { rows: ul } = await db.query(
      `SELECT r.start_date, r.end_date, r.days FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
       WHERE r.employee_id = $1 AND r.status = 'approved' AND NOT t.paid AND r.start_date <= $3 AND r.end_date >= $2`,
      [emp.id, range.start, range.end]
    );
    let days = 0;
    for (const l of ul) {
      const span = dayDiff(l.start_date, l.end_date);
      const inside = dayDiff(l.start_date > range.start ? l.start_date : range.start, l.end_date < range.end ? l.end_date : range.end);
      days += (Number(l.days) * inside) / span;
    }
    days = round2(days);
    if (days > 0) add("unpaid_leave", -days * r.daily, `${days} day(s) × RM${round2(r.daily)} (salary ÷ ${ot.monthly_divisor_days})`);
  }
  for (const a of emp.fixed_allowances || []) add(a.code === "travel_allowance" ? "travel_allowance" : "allowance", a.amount, "Fixed monthly allowance", { label: a.name });
  return { lines, attendanceIds: att.map((a) => a.id), otHours: round2(sums.overtime[1] + sums.rest_day[1] + sums.public_holiday[1]) };
}

/** Pay, EPF, PCB and zakat already counted this year before this month (approved or locked runs, plus previous employer). */
async function priorThisYear(db, emp, range) {
  const { rows } = await db.query(
    `SELECT p.epf_ee, p.pcb, p.zakat, p.calc FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
     WHERE p.employee_id = $1 AND r.status IN ('approved', 'locked') AND r.period >= $2 AND r.period < $3`,
    [emp.id, `${range.year}-01`, `${range.year}-${String(range.month).padStart(2, "0")}`]
  );
  const prior = { y: Number(emp.prev_employer_income) || 0, k: Number(emp.prev_employer_epf) || 0, x: Number(emp.prev_employer_pcb) || 0, z: 0 };
  for (const r of rows) {
    prior.y += (Number(r.calc?.pcb_y1) || 0) + (Number(r.calc?.pcb_yt) || 0);
    prior.k += Number(r.epf_ee) || 0;
    prior.x += Number(r.pcb) || 0;
    prior.z += Number(r.zakat) || 0;
  }
  return prior;
}

async function buildPayslip(db, run, emp, existing, settings) {
  const range = periodRange(run.period);
  const tables = await P.tablesOn(db, range.end);
  for (const k of KINDS) if (!tables[k]) throw new HttpError(400, `No ${k.toUpperCase()} table is in force for ${run.period}. Add one under Payroll → Rates.`);
  const auto = await autoLines(db, emp, range, tables, run.id);
  const manual = (existing?.lines || []).filter((l) => !l.auto);
  const lines = [...auto.lines, ...manual];
  const overrides = existing?.overrides || {};
  const prior = await priorThisYear(db, emp, range);
  const t = P.computePayslip(emp, lines, { date: range.end, month: range.month, prior, overrides, tables });
  const checks = [];
  const foreign = emp.citizenship === "foreign";
  if (!emp.bank_account) checks.push("No bank account: pay by cash or cheque, or add the account");
  if (!emp.ic_no) checks.push(foreign ? "No passport number" : "No IC number");
  if (!emp.dob) checks.push("No date of birth: age-based EPF/SOCSO/EIS rules can't be checked");
  if (t.epf_ee + t.epf_er > 0 && !emp.epf_no) checks.push("No EPF number");
  if (t.socso_ee + t.socso_er > 0 && !emp.socso_no) checks.push("No SOCSO number");
  if (t.pcb > 0 && !emp.tax_no) checks.push("No income tax number but PCB is due");
  if (t.net < 0) checks.push("Net pay is below zero");
  const minM = Number(settings.min_wage_monthly) || 0;
  const minH = Number(settings.min_wage_hourly) || 0;
  if (emp.pay_basis === "monthly" && emp.employment_type !== "part_time" && minM && emp.basic_pay < minM) checks.push(`Basic salary is below the minimum wage (RM${minM})`);
  if (emp.pay_basis === "hourly" && minH && emp.basic_pay < minH) checks.push(`Hourly rate is below the minimum wage (RM${minH}/hour)`);
  const maxOt = Number(settings.max_ot_hours_month) || 104;
  if (auto.otHours > maxOt) checks.push(`${auto.otHours} overtime hours: over the ${maxOt}-hour monthly limit`);
  const { rows: prev } = await db.query(
    `SELECT p.gross FROM payslips p JOIN payroll_runs r ON r.id = p.run_id WHERE p.employee_id = $1 AND r.period < $2 ORDER BY r.period DESC LIMIT 1`,
    [emp.id, run.period]
  );
  if (prev.length && prev[0].gross > 0 && Math.abs(t.gross - prev[0].gross) / prev[0].gross > 0.2) {
    checks.push(`Gross pay changed ${Math.round(((t.gross - prev[0].gross) / prev[0].gross) * 100)}% from last month (RM${prev[0].gross})`);
  }
  const { rows: pend } = await db.query(
    "SELECT count(*)::int AS n FROM attendance WHERE employee_id = $1 AND day BETWEEN $2 AND $3 AND status IN ('open', 'pending')",
    [emp.id, range.start, range.end]
  );
  if (pend[0].n) checks.push(`${pend[0].n} attendance record(s) this month not approved yet (not paid)`);
  if (t.calc.overridden.length) checks.push(`Amounts typed in by hand: ${t.calc.overridden.join(", ")}`);
  const snapshot = Object.fromEntries(SNAPSHOT.map((k) => [k, emp[k] ?? null]));
  const vals = [JSON.stringify(snapshot), JSON.stringify(lines), JSON.stringify(overrides), t.gross, t.epf_wage, t.socso_wage, t.epf_ee, t.epf_er, t.socso_ee, t.socso_er,
    t.socso_24h_ee, t.eis_ee, t.eis_er, t.pcb, t.zakat, t.other_deductions, t.net, t.employer_cost, JSON.stringify({ ...t.calc, attendance_ids: auto.attendanceIds }), JSON.stringify(checks)];
  const cols = ["snapshot", "lines", "overrides", "gross", "epf_wage", "socso_wage", "epf_ee", "epf_er", "socso_ee", "socso_er", "socso_24h_ee", "eis_ee", "eis_er", "pcb", "zakat",
    "other_deductions", "net", "employer_cost", "calc", "checks"];
  if (existing) {
    await db.query(`UPDATE payslips SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${cols.length + 1}`, [...vals, existing.id]);
  } else {
    await db.query(
      `INSERT INTO payslips (run_id, employee_id, ${cols.join(", ")}) VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(", ")})`,
      [run.id, emp.id, ...vals]
    );
  }
}

async function employeesForRun(db, range) {
  const { rows } = await db.query(
    `SELECT * FROM employees WHERE (start_date IS NULL OR start_date <= $2) AND (end_date IS NULL OR end_date >= $1)
       AND (status = 'active' OR (end_date IS NOT NULL AND end_date >= $1)) ORDER BY lower(full_name)`,
    [range.start, range.end]
  );
  return rows;
}

async function recalcRun(db, run) {
  const settings = await getSettings(db);
  const range = periodRange(run.period);
  const emps = await employeesForRun(db, range);
  const { rows: slips } = await db.query("SELECT * FROM payslips WHERE run_id = $1", [run.id]);
  const keep = new Set();
  for (const emp of emps) {
    const existing = slips.find((s) => s.employee_id === emp.id);
    await buildPayslip(db, run, emp, existing, settings);
    keep.add(emp.id);
  }
  // Someone no longer in the period (e.g. start date moved): drop their untouched payslip.
  for (const s of slips) if (!keep.has(s.employee_id) && !(s.lines || []).some((l) => !l.auto)) await db.query("DELETE FROM payslips WHERE id = $1", [s.id]);
}

// ---------- payroll runs ----------

async function loadRun(db, id, lock = false) {
  const { rows } = await db.query(`SELECT * FROM payroll_runs WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`, [id]);
  if (!rows.length) throw new HttpError(404, "Payroll not found");
  return rows[0];
}

router.get("/payroll-runs", requirePerm("payroll.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.*, count(p.id)::int AS staff, coalesce(sum(p.gross), 0)::float AS gross, coalesce(sum(p.net), 0)::float AS net,
            coalesce(sum(p.employer_cost), 0)::float AS employer_cost, coalesce(sum(jsonb_array_length(p.checks)), 0)::int AS checks
     FROM payroll_runs r LEFT JOIN payslips p ON p.run_id = r.id GROUP BY r.id ORDER BY r.period DESC`
  );
  res.json(rows);
});

router.post("/payroll-runs", requirePerm("payroll.edit"), async (req, res) => {
  const period = text(req.body?.period);
  periodRange(period);
  const run = await withTransaction(async (db) => {
    const { rows } = await db
      .query("INSERT INTO payroll_runs (period, pay_date, note, created_by) VALUES ($1, $2, $3, $4) RETURNING *", [
        period, parseDate(req.body?.pay_date, "pay date") || null, textOrNull(req.body?.note), req.user.username,
      ])
      .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "There is already a payroll for that month") : e));
    await recalcRun(db, rows[0]);
    await audit(db, req.user, "payroll.create", "payroll", rows[0].id, { period });
    return rows[0];
  });
  res.status(201).json(run);
});

const SLIP_LIST = `SELECT p.id, p.employee_id, p.snapshot->>'full_name' AS full_name, p.snapshot->>'emp_no' AS emp_no,
    p.snapshot->>'department' AS department, p.gross, p.epf_ee, p.epf_er, p.socso_ee, p.socso_er, p.socso_24h_ee, p.eis_ee, p.eis_er,
    p.pcb, p.zakat, p.other_deductions, p.net, p.employer_cost, p.checks FROM payslips p`;

router.get("/payroll-runs/:id", requirePerm("payroll.view"), async (req, res) => {
  const run = await loadRun(pool, idParam(req.params.id));
  const { rows } = await pool.query(`${SLIP_LIST} WHERE p.run_id = $1 ORDER BY lower(p.snapshot->>'full_name')`, [run.id]);
  const sum = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
  const totals = Object.fromEntries(["gross", "epf_ee", "epf_er", "socso_ee", "socso_er", "socso_24h_ee", "eis_ee", "eis_er", "pcb", "zakat", "other_deductions", "net", "employer_cost"].map((k) => [k, sum(k)]));
  res.json({ ...run, payslips: rows, totals });
});

router.post("/payroll-runs/:id/recalculate", requirePerm("payroll.edit"), async (req, res) => {
  await withTransaction(async (db) => {
    const run = await loadRun(db, idParam(req.params.id), true);
    if (run.status !== "draft") throw new HttpError(400, "Only a draft payroll can be recalculated. Send it back to draft first.");
    await recalcRun(db, run);
    await audit(db, req.user, "payroll.recalculate", "payroll", run.id, { period: run.period });
  });
  res.json({ ok: true });
});

router.post("/payroll-runs/:id/status", requirePerm("payroll.view"), async (req, res) => {
  const to = req.body?.status;
  const out = await withTransaction(async (db) => {
    const run = await loadRun(db, idParam(req.params.id), true);
    const role = req.user.role;
    if (run.status === "locked") throw new HttpError(400, "This payroll is locked and final");
    if (to === "approved") {
      if (!can(role, "payroll.approve")) throw new HttpError(403, "You can't approve payroll");
      if (run.status !== "draft") throw new HttpError(400, "Only a draft can be approved");
      const neg = await db.query("SELECT 1 FROM payslips WHERE run_id = $1 AND net < 0", [run.id]);
      if (neg.rows.length) throw new HttpError(400, "Someone's net pay is below zero. Fix it before approving.");
      // Refresh the figures first so approval covers exactly what is shown.
      await recalcRun(db, run);
      await db.query("UPDATE payroll_runs SET status = 'approved', approved_by = $1, approved_at = now() WHERE id = $2", [req.user.username, run.id]);
    } else if (to === "draft") {
      if (!can(role, "payroll.approve") && !can(role, "payroll.lock")) throw new HttpError(403, "You can't do this");
      if (run.status !== "approved") throw new HttpError(400, "Only an approved payroll can go back to draft");
      const later = await db.query("SELECT period FROM payroll_runs WHERE period > $1 AND status <> 'draft' AND period LIKE $2 LIMIT 1", [run.period, run.period.slice(0, 4) + "%"]);
      if (later.rows.length) throw new HttpError(400, `${later.rows[0].period} is already approved and its tax depends on this month. Send that back first.`);
      await db.query("UPDATE payroll_runs SET status = 'draft', approved_by = NULL, approved_at = NULL WHERE id = $1", [run.id]);
    } else if (to === "locked") {
      if (!can(role, "payroll.lock")) throw new HttpError(403, "You can't lock payroll");
      if (run.status !== "approved") throw new HttpError(400, "Approve the payroll before locking it");
      const earlier = await db.query("SELECT period FROM payroll_runs WHERE period < $1 AND status <> 'locked' AND period LIKE $2 LIMIT 1", [run.period, run.period.slice(0, 4) + "%"]);
      if (earlier.rows.length) throw new HttpError(400, `Lock ${earlier.rows[0].period} first`);
      const { rows: slips } = await db.query("SELECT calc FROM payslips WHERE run_id = $1", [run.id]);
      const ids = slips.flatMap((s) => s.calc?.attendance_ids || []);
      if (ids.length) await db.query("UPDATE attendance SET payroll_run_id = $1 WHERE id = ANY($2::int[])", [run.id, ids]);
      await db.query("UPDATE payroll_runs SET status = 'locked', locked_by = $1, locked_at = now() WHERE id = $2", [req.user.username, run.id]);
    } else throw new HttpError(400, "Unknown status");
    await audit(db, req.user, `payroll.${to}`, "payroll", run.id, { period: run.period });
    return loadRun(db, run.id);
  });
  res.json(out);
});

router.delete("/payroll-runs/:id", requirePerm("payroll.edit"), async (req, res) => {
  await withTransaction(async (db) => {
    const run = await loadRun(db, idParam(req.params.id), true);
    if (run.status !== "draft") throw new HttpError(400, "Only a draft payroll can be deleted");
    await db.query("DELETE FROM payroll_runs WHERE id = $1", [run.id]);
    await audit(db, req.user, "payroll.delete", "payroll", run.id, { period: run.period });
  });
  res.status(204).end();
});

// ---------- payslips ----------

async function loadSlip(db, id) {
  const { rows } = await db.query(
    "SELECT p.*, r.period, r.status AS run_status, r.pay_date FROM payslips p JOIN payroll_runs r ON r.id = p.run_id WHERE p.id = $1",
    [id]
  );
  if (!rows.length) throw new HttpError(404, "Payslip not found");
  return rows[0];
}

async function withYtd(db, slip) {
  const { rows } = await db.query(
    `SELECT coalesce(sum(p.gross),0)::float AS gross, coalesce(sum(p.epf_ee),0)::float AS epf_ee, coalesce(sum(p.socso_ee + p.socso_24h_ee),0)::float AS socso_ee,
            coalesce(sum(p.eis_ee),0)::float AS eis_ee, coalesce(sum(p.pcb),0)::float AS pcb, coalesce(sum(p.net),0)::float AS net
     FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
     WHERE p.employee_id = $1 AND r.period LIKE $2 AND r.period <= $3 AND (r.status <> 'draft' OR r.id = $4)`,
    [slip.employee_id, slip.period.slice(0, 4) + "%", slip.period, slip.run_id]
  );
  const s = await getSettings(db);
  return { ...slip, ytd: rows[0], company: { name: s.company_name || "Cheevit Cheeva", address: s.company_address || null, epf_no: s.employer_epf_no || null, socso_no: s.employer_socso_no || null, tax_no: s.employer_tax_no || null } };
}

router.get("/payslips/:id", requirePerm("payroll.view"), async (req, res) => {
  res.json(await withYtd(pool, await loadSlip(pool, idParam(req.params.id))));
});

router.put("/payslips/:id", requirePerm("payroll.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  await withTransaction(async (db) => {
    const slip = await loadSlip(db, id);
    if (slip.run_status !== "draft") throw new HttpError(400, "This payroll is no longer a draft");
    const manual = (Array.isArray(b.lines) ? b.lines : [])
      .map((l) => {
        const def = P.LINE_TYPES[l.code];
        if (!def) throw new HttpError(400, "Unknown pay item");
        const amount = round2(Number(l.amount));
        if (!Number.isFinite(amount) || amount === 0) return null;
        return { code: l.code, label: text(l.label) || def.label, type: def.type, amount, detail: textOrNull(l.detail), auto: false };
      })
      .filter(Boolean);
    const overrides = {};
    for (const k of ["epf_ee", "epf_er", "socso_ee", "socso_er", "socso_24h_ee", "eis_ee", "eis_er", "pcb"]) {
      const v = b.overrides?.[k];
      if (v !== undefined && v !== null && v !== "") {
        if (!Number.isFinite(Number(v)) || Number(v) < 0) throw new HttpError(400, "Typed-in amounts must be zero or more");
        overrides[k] = round2(Number(v));
      }
    }
    const run = await loadRun(db, slip.run_id);
    const emp = (await db.query("SELECT * FROM employees WHERE id = $1", [slip.employee_id])).rows[0];
    await buildPayslip(db, run, emp, { ...slip, lines: [...slip.lines.filter((l) => l.auto), ...manual], overrides }, await getSettings(db));
    await audit(db, req.user, "payslip.edit", "payslip", id, { employee: emp.full_name, period: run.period, lines: manual, overrides });
  });
  res.json(await withYtd(pool, await loadSlip(pool, id)));
});

// ---------- staff self-service ----------

router.get("/me/payslips", requirePerm("me.payslips"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, r.period, r.pay_date, p.gross, p.net FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
     JOIN employees e ON e.id = p.employee_id WHERE e.user_id = $1 AND r.status = 'locked' ORDER BY r.period DESC`,
    [req.user.sub]
  );
  res.json(rows);
});

router.get("/me/payslips/:id", requirePerm("me.payslips"), async (req, res) => {
  const slip = await loadSlip(pool, idParam(req.params.id));
  const own = await pool.query("SELECT 1 FROM employees WHERE id = $1 AND user_id = $2", [slip.employee_id, req.user.sub]);
  if (!own.rows.length || slip.run_status !== "locked") throw new HttpError(404, "Payslip not found");
  const out = await withYtd(pool, slip);
  delete out.overrides;
  delete out.checks;
  res.json(out);
});

// ---------- exports (CSV for the bank, KWSP, PERKESO, LHDN and accounts) ----------

const csv = (cols, rows) => {
  const cell = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map((c) => cell(c[1])).join(","), ...rows.map((r) => cols.map((c) => cell(typeof c[0] === "function" ? c[0](r) : r[c[0]])).join(","))].join("\n");
};

const EXPORTS = {
  bank: {
    title: "Bank payment list",
    cols: [[(r) => r.snapshot.full_name, "Name"], [(r) => r.snapshot.ic_no, "IC / passport"], [(r) => r.snapshot.bank_name, "Bank"], [(r) => r.snapshot.bank_account, "Account no"], ["net", "Amount (RM)"]],
  },
  epf: {
    title: "EPF (KWSP) contributions",
    cols: [[(r) => r.snapshot.epf_no, "EPF member no"], [(r) => r.snapshot.ic_no, "IC / passport"], [(r) => r.snapshot.full_name, "Name"], ["epf_wage", "Wages (RM)"], ["epf_er", "Employer (RM)"], ["epf_ee", "Employee (RM)"]],
  },
  socso: {
    title: "SOCSO (PERKESO) and EIS contributions",
    cols: [[(r) => r.snapshot.socso_no || r.snapshot.ic_no, "SOCSO no / IC"], [(r) => r.snapshot.full_name, "Name"], ["socso_wage", "Wages (RM)"], ["socso_er", "SOCSO employer"], ["socso_ee", "SOCSO employee"],
      ["socso_24h_ee", "24-hour protection (employee)"], ["eis_er", "EIS employer"], ["eis_ee", "EIS employee"]],
  },
  pcb: {
    title: "PCB / MTD",
    cols: [[(r) => r.snapshot.tax_no, "Tax no"], [(r) => r.snapshot.ic_no, "IC / passport"], [(r) => r.snapshot.full_name, "Name"], ["pcb", "PCB (RM)"], ["zakat", "Zakat (RM)"]],
  },
};

router.get("/payroll-runs/:id/export/:kind", requirePerm("payroll.view"), async (req, res) => {
  const run = await loadRun(pool, idParam(req.params.id));
  const { rows } = await pool.query("SELECT * FROM payslips WHERE run_id = $1 ORDER BY lower(snapshot->>'full_name')", [run.id]);
  let body;
  if (req.params.kind === "journal") {
    const t = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
    const gross = t("gross"), erEpf = t("epf_er"), erSocso = t("socso_er"), erEis = t("eis_er");
    const lines = [
      ["Salaries and wages", gross, ""], ["Employer EPF", erEpf, ""], ["Employer SOCSO", erSocso, ""], ["Employer EIS", erEis, ""],
      ["EPF payable", "", round2(t("epf_ee") + erEpf)], ["SOCSO payable", "", round2(t("socso_ee") + t("socso_24h_ee") + erSocso)], ["EIS payable", "", round2(t("eis_ee") + erEis)],
      ["PCB payable", "", t("pcb")], ["Zakat payable", "", t("zakat")], ["Other deductions (advances, loans)", "", t("other_deductions")], ["Net salaries payable", "", t("net")],
    ];
    body = csv([[0, "Account"], [1, "Debit (RM)"], [2, "Credit (RM)"]], lines);
  } else {
    const e = EXPORTS[req.params.kind];
    if (!e) throw new HttpError(404, "Unknown export");
    body = csv(e.cols, rows);
  }
  await audit(null, req.user, "payroll.export", "payroll", run.id, { kind: req.params.kind });
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="payroll-${run.period}-${req.params.kind}.csv"`);
  res.send("﻿" + body);
});

// ---------- reports (added to the Reports page) ----------

function addReports(REPORTS) {
  const runsIn = `JOIN payroll_runs r ON r.id = p.run_id WHERE r.status <> 'draft' AND r.period BETWEEN to_char($1::date, 'YYYY-MM') AND to_char($2::date, 'YYYY-MM')`;
  Object.assign(REPORTS, {
    payroll_summary: {
      title: "Payroll summary by staff member",
      perm: "payroll.view",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT r.period, p.snapshot->>'full_name' AS name, p.snapshot->>'department' AS department, p.gross, p.epf_ee + p.socso_ee + p.socso_24h_ee + p.eis_ee AS statutory_ee,
                  p.pcb, p.other_deductions, p.net, p.epf_er + p.socso_er + p.eis_er AS statutory_er, p.employer_cost
           FROM payslips p ${runsIn} ORDER BY r.period, name`,
          [from, to]
        );
        const t = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
        return {
          columns: [["period", "Month"], ["name", "Staff"], ["department", "Department"], ["gross", "Gross", "money"], ["statutory_ee", "EPF/SOCSO/EIS (staff)", "money"], ["pcb", "PCB", "money"],
            ["other_deductions", "Other deductions", "money"], ["net", "Net pay", "money"], ["statutory_er", "Employer contributions", "money"], ["employer_cost", "Total cost", "money"]],
          rows,
          totals: Object.fromEntries(["gross", "statutory_ee", "pcb", "other_deductions", "net", "statutory_er", "employer_cost"].map((k) => [k, t(k)])),
        };
      },
    },
    labour_cost: {
      title: "Labour cost by department",
      perm: "payroll.view",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT coalesce(p.snapshot->>'department', '—') AS department, count(DISTINCT p.employee_id)::int AS staff, sum(p.gross)::float AS gross,
                  sum(p.epf_er + p.socso_er + p.eis_er)::float AS employer_statutory, sum(p.employer_cost)::float AS employer_cost
           FROM payslips p ${runsIn} GROUP BY 1 ORDER BY 1`,
          [from, to]
        );
        const t = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
        return {
          columns: [["department", "Department"], ["staff", "Staff", "num"], ["gross", "Gross pay", "money"], ["employer_statutory", "Employer EPF/SOCSO/EIS", "money"], ["employer_cost", "Total labour cost", "money"]],
          rows,
          totals: { gross: t("gross"), employer_statutory: t("employer_statutory"), employer_cost: t("employer_cost") },
        };
      },
    },
    statutory_summary: {
      title: "EPF, SOCSO, EIS and PCB summary",
      perm: "payroll.view",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT r.period, count(*)::int AS staff, sum(p.epf_ee)::float AS epf_ee, sum(p.epf_er)::float AS epf_er, sum(p.socso_ee + p.socso_24h_ee)::float AS socso_ee,
                  sum(p.socso_er)::float AS socso_er, sum(p.eis_ee)::float AS eis_ee, sum(p.eis_er)::float AS eis_er, sum(p.pcb)::float AS pcb, sum(p.zakat)::float AS zakat,
                  to_char((r.period || '-01')::date + interval '1 month' + interval '14 days', 'YYYY-MM-DD') AS due
           FROM payslips p ${runsIn} GROUP BY r.period ORDER BY r.period`,
          [from, to]
        );
        const t = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
        return {
          columns: [["period", "Month"], ["staff", "Staff", "num"], ["epf_ee", "EPF staff", "money"], ["epf_er", "EPF employer", "money"], ["socso_ee", "SOCSO staff", "money"], ["socso_er", "SOCSO employer", "money"],
            ["eis_ee", "EIS staff", "money"], ["eis_er", "EIS employer", "money"], ["pcb", "PCB", "money"], ["zakat", "Zakat", "money"], ["due", "Pay by", "date"]],
          rows,
          totals: Object.fromEntries(["epf_ee", "epf_er", "socso_ee", "socso_er", "eis_ee", "eis_er", "pcb", "zakat"].map((k) => [k, t(k)])),
        };
      },
    },
    overtime_analysis: {
      title: "Overtime and allowances",
      perm: "payroll.view",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT p.snapshot->>'full_name' AS name, p.snapshot->>'department' AS department,
                  sum(coalesce((SELECT sum((l->>'hours')::numeric) FROM jsonb_array_elements(p.lines) l WHERE l->>'code' IN ('overtime','rest_day','public_holiday')), 0))::float AS ot_hours,
                  sum(coalesce((SELECT sum((l->>'amount')::numeric) FROM jsonb_array_elements(p.lines) l WHERE l->>'code' IN ('overtime','rest_day','public_holiday')), 0))::float AS ot_pay,
                  sum(coalesce((SELECT sum((l->>'amount')::numeric) FROM jsonb_array_elements(p.lines) l WHERE l->>'code' IN ('allowance','travel_allowance')), 0))::float AS allowances
           FROM payslips p ${runsIn} GROUP BY 1, 2 ORDER BY ot_pay DESC`,
          [from, to]
        );
        const t = (k) => round2(rows.reduce((s, r) => s + Number(r[k]), 0));
        return {
          columns: [["name", "Staff"], ["department", "Department"], ["ot_hours", "Extra hours", "num"], ["ot_pay", "Overtime & holiday pay", "money"], ["allowances", "Allowances", "money"]],
          rows,
          totals: { ot_hours: t("ot_hours"), ot_pay: t("ot_pay"), allowances: t("allowances") },
        };
      },
    },
    payroll_variance: {
      title: "Payroll change vs previous month",
      perm: "payroll.view",
      dated: true,
      async run({ to }) {
        const { rows } = await pool.query(
          `WITH cur AS (SELECT r.period FROM payroll_runs r WHERE r.status <> 'draft' AND r.period <= to_char($1::date, 'YYYY-MM') ORDER BY r.period DESC LIMIT 1),
                prev AS (SELECT r.period FROM payroll_runs r, cur WHERE r.status <> 'draft' AND r.period < cur.period ORDER BY r.period DESC LIMIT 1)
           SELECT coalesce(a.snapshot->>'full_name', b.snapshot->>'full_name') AS name, (SELECT period FROM cur) AS period,
                  b.gross::float AS prev_gross, a.gross::float AS gross, (coalesce(a.gross,0) - coalesce(b.gross,0))::float AS change,
                  b.net::float AS prev_net, a.net::float AS net
           FROM (SELECT p.* FROM payslips p JOIN payroll_runs r ON r.id = p.run_id WHERE r.period = (SELECT period FROM cur)) a
           FULL JOIN (SELECT p.* FROM payslips p JOIN payroll_runs r ON r.id = p.run_id WHERE r.period = (SELECT period FROM prev)) b ON a.employee_id = b.employee_id
           ORDER BY abs(coalesce(a.gross,0) - coalesce(b.gross,0)) DESC`,
          [to]
        );
        return {
          columns: [["name", "Staff"], ["period", "Month"], ["prev_gross", "Last month gross", "money"], ["gross", "This month gross", "money"], ["change", "Change", "money"], ["prev_net", "Last month net", "money"], ["net", "This month net", "money"]],
          rows,
        };
      },
    },
    annual_remuneration: {
      title: "Yearly pay for EA forms",
      perm: "payroll.view",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT p.snapshot->>'full_name' AS name, p.snapshot->>'ic_no' AS ic_no, p.snapshot->>'tax_no' AS tax_no, sum(p.gross)::float AS gross,
                  sum(p.epf_ee)::float AS epf_ee, sum(p.socso_ee + p.socso_24h_ee + p.eis_ee)::float AS socso_eis_ee, sum(p.pcb)::float AS pcb, sum(p.zakat)::float AS zakat
           FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
           WHERE r.status = 'locked' AND r.period BETWEEN to_char($1::date, 'YYYY-MM') AND to_char($2::date, 'YYYY-MM')
           GROUP BY p.employee_id, 1, 2, 3 ORDER BY 1`,
          [from, to]
        );
        return {
          columns: [["name", "Staff"], ["ic_no", "IC / passport"], ["tax_no", "Tax no"], ["gross", "Total pay", "money"], ["epf_ee", "EPF (staff)", "money"], ["socso_eis_ee", "SOCSO + EIS (staff)", "money"],
            ["pcb", "PCB", "money"], ["zakat", "Zakat", "money"]],
          rows,
        };
      },
    },
    attendance_exceptions: {
      title: "Lateness, early leaving and missed punches",
      perm: "attendance.approve",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT a.day, e.full_name AS name, a.late_mins, a.early_mins, a.worked_hours, a.ot_hours,
                  CASE WHEN a.clock_out IS NULL THEN 'No clock-out' WHEN a.correction IS NOT NULL THEN 'Correction asked' ELSE '' END AS issue, a.status
           FROM attendance a JOIN employees e ON e.id = a.employee_id
           WHERE a.day BETWEEN $1 AND $2 AND (a.late_mins > 0 OR a.early_mins > 0 OR a.clock_out IS NULL OR a.correction IS NOT NULL)
           ORDER BY a.day DESC, name`,
          [from, to]
        );
        return {
          columns: [["day", "Date", "date"], ["name", "Staff"], ["late_mins", "Late (min)", "num"], ["early_mins", "Left early (min)", "num"], ["worked_hours", "Hours", "num"], ["ot_hours", "Extra hours", "num"],
            ["issue", "Issue"], ["status", "Status"]],
          rows,
        };
      },
    },
    leave_taken: {
      title: "Leave taken",
      perm: "leave.approve",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT e.full_name AS name, t.name AS type, r.start_date, r.end_date, r.days, r.status, r.decided_by
           FROM leave_requests r JOIN employees e ON e.id = r.employee_id JOIN leave_types t ON t.id = r.leave_type_id
           WHERE r.start_date <= $2 AND r.end_date >= $1 AND r.status IN ('approved', 'pending') ORDER BY r.start_date`,
          [from, to]
        );
        return {
          columns: [["name", "Staff"], ["type", "Leave"], ["start_date", "From", "date"], ["end_date", "To", "date"], ["days", "Days", "num"], ["status", "Status"], ["decided_by", "Approved by"]],
          rows,
          totals: { days: round2(rows.filter((r) => r.status === "approved").reduce((s, r) => s + Number(r.days), 0)) },
        };
      },
    },
  });
}

module.exports = router;
module.exports.addReports = addReports;
module.exports.periodRange = periodRange;
