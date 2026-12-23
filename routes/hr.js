// Staff records, roster, clock in/out and attendance, leave, and the staff member's own page.
const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");

const router = express.Router();
const TZ = "Asia/Kuala_Lumpur";
const MAX_FILE = 10 * 1024 * 1024;
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

/** Today's date in Malaysia (the server itself may run in UTC). */
const todayMY = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const PAY_FIELDS = ["basic_pay", "pay_basis", "fixed_allowances", "bank_name", "bank_account", "epf_extra_pct", "tax_marital", "tax_children",
  "tax_disabled", "tax_spouse_disabled", "tax_extra_relief", "tax_zakat_monthly", "prev_employer_income", "prev_employer_epf", "prev_employer_pcb", "tax_resident"];
const PRIVATE_FIELDS = ["ic_no", "dob", "address", "epf_no", "socso_no", "tax_no", "notes"];

function hidePay(req, e) {
  if (!e) return e;
  const out = { ...e };
  delete out.clock_pin;
  out.has_pin = !!e.clock_pin;
  if (!can(req.user.role, "hr.pay")) for (const f of PAY_FIELDS) delete out[f];
  if (!can(req.user.role, "hr.edit")) for (const f of PRIVATE_FIELDS) delete out[f];
  return out;
}

async function myEmployee(req, { required = true } = {}) {
  const { rows } = await pool.query("SELECT * FROM employees WHERE user_id = $1", [req.user.sub]);
  if (!rows.length && required) throw new HttpError(403, "Your login isn't linked to a staff record yet. Ask your manager to link it.");
  return rows[0] || null;
}

// ---------- employees ----------

const EMP_TYPES = ["permanent", "contract", "part_time", "casual", "probation"];

function employeeInput(b) {
  const pick = (k, fn) => (b[k] === undefined ? undefined : fn(b[k]));
  const oneOf = (list, dflt) => (v) => (list.includes(v) ? v : dflt);
  const bool = (v) => v === true || v === "true" || v === "on" || v === 1;
  const num = (k, opts) => parseNumber(b[k], k.replace(/_/g, " "), opts);
  const f = {
    emp_no: pick("emp_no", text),
    full_name: pick("full_name", text),
    preferred_name: pick("preferred_name", textOrNull),
    user_id: b.user_id === undefined ? undefined : Number(b.user_id) || null,
    ic_no: pick("ic_no", textOrNull),
    dob: parseDate(b.dob, "date of birth"),
    gender: pick("gender", textOrNull),
    citizenship: pick("citizenship", oneOf(["citizen", "pr", "foreign"], "citizen")),
    phone: pick("phone", textOrNull),
    email: pick("email", textOrNull),
    address: pick("address", textOrNull),
    emergency_name: pick("emergency_name", textOrNull),
    emergency_phone: pick("emergency_phone", textOrNull),
    job_title: pick("job_title", textOrNull),
    department: pick("department", textOrNull),
    outlet: pick("outlet", textOrNull),
    manager_name: pick("manager_name", textOrNull),
    employment_type: pick("employment_type", oneOf(EMP_TYPES, "permanent")),
    status: pick("status", oneOf(["active", "resigned", "terminated"], "active")),
    start_date: parseDate(b.start_date, "start date"),
    confirm_date: parseDate(b.confirm_date, "confirmation date"),
    end_date: parseDate(b.end_date, "end date"),
    pay_basis: pick("pay_basis", oneOf(["monthly", "daily", "hourly"], "monthly")),
    basic_pay: num("basic_pay"),
    normal_hours_per_day: num("normal_hours_per_day"),
    work_days_per_week: num("work_days_per_week", { decimals: 1 }),
    fixed_allowances: b.fixed_allowances === undefined ? undefined : JSON.stringify(
      (Array.isArray(b.fixed_allowances) ? b.fixed_allowances : [])
        .map((a) => ({ name: text(a.name), amount: parseNumber(a.amount, "allowance") || 0, code: a.code === "travel_allowance" ? "travel_allowance" : "allowance" }))
        .filter((a) => a.name && a.amount > 0)
    ),
    bank_name: pick("bank_name", textOrNull),
    bank_account: pick("bank_account", textOrNull),
    epf_no: pick("epf_no", textOrNull),
    socso_no: pick("socso_no", textOrNull),
    tax_no: pick("tax_no", textOrNull),
    eis_exempt: pick("eis_exempt", bool),
    socso_24h: pick("socso_24h", bool),
    epf_extra_pct: num("epf_extra_pct"),
    tax_resident: pick("tax_resident", bool),
    tax_marital: pick("tax_marital", oneOf(["single", "married_spouse_not_working", "married_spouse_working"], "single")),
    tax_children: num("tax_children", { decimals: 1 }),
    tax_disabled: pick("tax_disabled", bool),
    tax_spouse_disabled: pick("tax_spouse_disabled", bool),
    tax_extra_relief: num("tax_extra_relief"),
    tax_zakat_monthly: num("tax_zakat_monthly"),
    prev_employer_income: num("prev_employer_income"),
    prev_employer_epf: num("prev_employer_epf"),
    prev_employer_pcb: num("prev_employer_pcb"),
    notes: pick("notes", textOrNull),
  };
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
  if (f.full_name === "") throw new HttpError(400, "Name is required");
  if (f.normal_hours_per_day === 0) throw new HttpError(400, "Normal hours per day must be above zero");
  return f;
}

function uniqueErr(e) {
  if (e.code === "23505") return new HttpError(409, /user/.test(e.constraint || "") ? "That login is already linked to another staff member" : "That employee number is already used");
  return e;
}

router.get("/employees", requirePerm("hr.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT e.*, u.username FROM employees e LEFT JOIN users u ON u.id = e.user_id
     WHERE ($1 OR e.status = 'active') ORDER BY e.status = 'active' DESC, lower(e.full_name)`,
    [req.query.all === "1"]
  );
  res.json(rows.map((r) => hidePay(req, r)));
});

router.get("/employees/:id", requirePerm("hr.view"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("SELECT e.*, u.username FROM employees e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Staff member not found");
  const emp = hidePay(req, rows[0]);
  const { rows: events } = await pool.query("SELECT * FROM employee_events WHERE employee_id = $1 ORDER BY effective_date DESC, id DESC", [id]);
  emp.events = events
    .filter((e) => (e.kind !== "salary" || can(req.user.role, "hr.pay")) && (e.kind !== "disciplinary" || can(req.user.role, "hr.edit")))
    .map((e) => (can(req.user.role, "hr.pay") || !e.details ? e : { ...e, details: Object.fromEntries(Object.entries(e.details).filter(([k]) => !PAY_FIELDS.includes(k))) }));
  emp.documents = can(req.user.role, "hr.files")
    ? (await pool.query("SELECT id, filename, mime, size, doc_kind, uploaded_by, created_at FROM documents WHERE employee_id = $1 ORDER BY created_at DESC", [id])).rows
        .filter((d) => d.doc_kind !== "contract" || can(req.user.role, "hr.pay")) // contracts state the salary
    : [];
  emp.leave = await leaveBalances(pool, rows[0], Number(req.query.year) || Number(todayMY().slice(0, 4)));
  res.json(emp);
});

async function nextEmpNo(db) {
  const { rows } = await db.query("SELECT emp_no FROM employees WHERE emp_no ~ '^E[0-9]+$' ORDER BY length(emp_no) DESC, emp_no DESC LIMIT 1");
  const n = rows.length ? Number(rows[0].emp_no.slice(1)) + 1 : 1;
  return "E" + String(n).padStart(3, "0");
}

router.post("/employees", requirePerm("hr.edit"), async (req, res) => {
  const f = employeeInput(req.body || {});
  if (!f.full_name) throw new HttpError(400, "Name is required");
  if (!can(req.user.role, "hr.pay")) for (const k of PAY_FIELDS) delete f[k];
  const out = await withTransaction(async (db) => {
    if (!f.emp_no) f.emp_no = await nextEmpNo(db);
    const keys = Object.keys(f);
    const { rows } = await db
      .query(`INSERT INTO employees (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(f))
      .catch((e) => Promise.reject(uniqueErr(e)));
    await db.query(
      "INSERT INTO employee_events (employee_id, kind, effective_date, details, note, created_by) VALUES ($1, 'joined', COALESCE($2::date, current_date), $3, NULL, $4)",
      [rows[0].id, rows[0].start_date, JSON.stringify({ job_title: rows[0].job_title, basic_pay: rows[0].basic_pay, pay_basis: rows[0].pay_basis }), req.user.username]
    );
    await audit(db, req.user, "employee.create", "employee", rows[0].id, { name: rows[0].full_name, emp_no: rows[0].emp_no });
    return rows[0];
  });
  res.status(201).json(hidePay(req, out));
});

const TRACKED = { basic_pay: "salary", pay_basis: "salary", job_title: "promotion", department: "transfer", outlet: "transfer", employment_type: "contract", status: "contract", end_date: "contract" };

router.put("/employees/:id", requirePerm("hr.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const f = employeeInput(b);
  if (!can(req.user.role, "hr.pay")) for (const k of PAY_FIELDS) delete f[k];
  const keys = Object.keys(f);
  if (!keys.length) throw new HttpError(400, "Nothing to update");
  const out = await withTransaction(async (db) => {
    const { rows: before } = await db.query("SELECT * FROM employees WHERE id = $1 FOR UPDATE", [id]);
    if (!before.length) throw new HttpError(404, "Staff member not found");
    const { rows } = await db
      .query(
        `UPDATE employees SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1} RETURNING *`,
        [...Object.values(f), id]
      )
      .catch((e) => Promise.reject(uniqueErr(e)));
    const changes = {};
    for (const k of keys) {
      const a = before[0][k], z = rows[0][k];
      if (JSON.stringify(a ?? null) !== JSON.stringify(z ?? null)) changes[k] = PAY_FIELDS.includes(k) && k.startsWith("bank") ? { changed: true } : { from: a, to: z };
    }
    const byKind = {};
    for (const k of Object.keys(changes)) if (TRACKED[k]) (byKind[TRACKED[k]] ||= {})[k] = changes[k];
    const eff = parseDate(b.effective_date, "effective date") || todayMY();
    for (const [kind, details] of Object.entries(byKind)) {
      await db.query(
        "INSERT INTO employee_events (employee_id, kind, effective_date, details, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
        [id, kind, eff, JSON.stringify(details), textOrNull(b.change_note), req.user.username]
      );
    }
    if (Object.keys(changes).length) await audit(db, req.user, "employee.update", "employee", id, { name: rows[0].full_name, changes });
    return rows[0];
  });
  res.json(hidePay(req, out));
});

router.delete("/employees/:id", requirePerm("hr.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT id, emp_no, full_name FROM employees WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Staff member not found");
    // Draft payslips are dropped (the draft is worked out again); approved and locked ones stay.
    await db.query("DELETE FROM payslips p USING payroll_runs r WHERE r.id = p.run_id AND p.employee_id = $1 AND r.status = 'draft'", [id]);
    const kept = (await db.query("SELECT count(*)::int AS n FROM payslips WHERE employee_id = $1", [id])).rows[0].n;
    await db.query("DELETE FROM employees WHERE id = $1", [id]);
    await audit(db, req.user, "employee.delete", "employee", id, { name: rows[0].full_name, emp_no: rows[0].emp_no, payslips_kept: kept });
    return { ok: true, payslips_kept: kept };
  });
  res.json(out);
});

router.post("/employees/:id/events", requirePerm("hr.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const kind = ["note", "disciplinary", "promotion", "transfer", "contract", "salary", "training"].includes(b.kind) ? b.kind : "note";
  const note = text(b.note);
  if (!note) throw new HttpError(400, "Write what happened");
  const { rows } = await pool.query(
    "INSERT INTO employee_events (employee_id, kind, effective_date, note, created_by) VALUES ($1, $2, COALESCE($3::date, current_date), $4, $5) RETURNING *",
    [id, kind, parseDate(b.effective_date, "date") || null, note, req.user.username]
  );
  await audit(null, req.user, "employee.event", "employee", id, { kind });
  res.status(201).json(rows[0]);
});

router.post("/employees/:id/pin", requirePerm("hr.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const pin = text(req.body?.pin);
  if (!/^\d{4,6}$/.test(pin)) throw new HttpError(400, "The PIN must be 4 to 6 digits");
  const { rowCount } = await pool.query("UPDATE employees SET clock_pin = $1 WHERE id = $2", [await bcrypt.hash(pin, 8), id]);
  if (!rowCount) throw new HttpError(404, "Staff member not found");
  await audit(null, req.user, "employee.pin", "employee", id, null);
  res.json({ ok: true });
});

// ---------- restricted staff files ----------

router.post("/hr-files", express.raw({ type: () => true, limit: MAX_FILE }), async (req, res) => {
  const mime = (req.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(mime)) throw new HttpError(400, "Please upload a PDF or a photo");
  const data = req.body;
  if (!Buffer.isBuffer(data) || !data.length) throw new HttpError(400, "The file is empty");
  let employeeId = Number(req.query.employee_id) || null;
  if (!can(req.user.role, "hr.files") || !employeeId) {
    const me = await myEmployee(req);
    employeeId = me.id; // staff can only add their own (e.g. a medical certificate)
  }
  let filename = "upload";
  try {
    filename = decodeURIComponent(req.get("x-filename") || "upload").slice(0, 200);
  } catch {}
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const { rows } = await pool.query(
    `INSERT INTO documents (filename, mime, size, sha256, data, uploaded_by, employee_id, doc_kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, filename, mime, size, doc_kind, created_at`,
    [filename, mime, data.length, sha256, data, req.user.username, employeeId, text(req.query.kind) || "other"]
  );
  await audit(null, req.user, "employee.file", "employee", employeeId, { filename, kind: rows[0].doc_kind });
  res.status(201).json(rows[0]);
});

router.get("/hr-files/:id", async (req, res) => {
  const { rows } = await pool.query("SELECT filename, mime, data, employee_id, doc_kind FROM documents WHERE id = $1 AND employee_id IS NOT NULL", [idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "File not found");
  let allowed = can(req.user.role, "hr.files") && (rows[0].doc_kind !== "contract" || can(req.user.role, "hr.pay"));
  if (!allowed && can(req.user.role, "leave.approve")) {
    // managers may open a medical certificate attached to a leave request
    allowed = (await pool.query("SELECT 1 FROM leave_requests WHERE document_id = $1", [idParam(req.params.id)])).rows.length > 0;
  }
  if (!allowed) allowed = (await myEmployee(req, { required: false }))?.id === rows[0].employee_id;
  if (!allowed) throw new HttpError(403, "You don't have access to this file");
  res.set("Content-Type", rows[0].mime);
  res.set("Content-Disposition", `inline; filename="${encodeURIComponent(rows[0].filename)}"`);
  res.set("Cache-Control", "private, no-store");
  res.send(rows[0].data);
});

// ---------- public holidays ----------

router.get("/holidays", async (req, res) => {
  const year = Number(req.query.year) || Number(todayMY().slice(0, 4));
  const { rows } = await pool.query("SELECT day, name FROM public_holidays WHERE extract(year FROM day) = $1 ORDER BY day", [year]);
  res.json(rows);
});

router.post("/holidays", requirePerm("hr.edit"), async (req, res) => {
  const day = parseDate(req.body?.day, "date");
  const name = text(req.body?.name);
  if (!day || !name) throw new HttpError(400, "Date and name are required");
  await pool.query("INSERT INTO public_holidays (day, name) VALUES ($1, $2) ON CONFLICT (day) DO UPDATE SET name = EXCLUDED.name", [day, name]);
  await audit(null, req.user, "holiday.save", "holiday", day, { name });
  res.status(201).json({ day, name });
});

router.delete("/holidays/:day", requirePerm("hr.edit"), async (req, res) => {
  await pool.query("DELETE FROM public_holidays WHERE day = $1", [parseDate(req.params.day)]);
  res.status(204).end();
});

// ---------- roster ----------

const timeOf = (v, field) => {
  const t = text(v);
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) throw new HttpError(400, `${field} must be a time like 09:00`);
  return t;
};

function shiftInput(b) {
  return {
    employee_id: Number(b.employee_id) || null,
    day: parseDate(b.day, "date"),
    start_time: timeOf(b.start_time, "Start"),
    end_time: timeOf(b.end_time, "End"),
    break_mins: Math.max(0, Math.round(Number(b.break_mins) || 0)),
    role: textOrNull(b.role),
    outlet: textOrNull(b.outlet),
    note: textOrNull(b.note),
  };
}

router.get("/shifts", requirePerm("roster.view"), async (req, res) => {
  const from = parseDate(String(req.query.from || todayMY()), "from");
  const to = parseDate(String(req.query.to || from), "to");
  const { rows: shifts } = await pool.query(
    `SELECT s.*, to_char(s.start_time, 'HH24:MI') AS start_time, to_char(s.end_time, 'HH24:MI') AS end_time
     FROM shifts s WHERE s.day BETWEEN $1 AND $2 ORDER BY s.day, s.start_time`,
    [from, to]
  );
  const { rows: leave } = await pool.query(
    `SELECT r.employee_id, r.start_date, r.end_date, r.status, t.name AS type FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
     WHERE r.status IN ('approved', 'pending') AND r.start_date <= $2 AND r.end_date >= $1`,
    [from, to]
  );
  // Why a colleague is away, and requests still waiting, are between them and the managers.
  const manages = can(req.user.role, "roster.edit");
  const me = manages ? null : await myEmployee(req, { required: false });
  const shownLeave = manages ? leave : leave
    .filter((l) => l.status === "approved" || l.employee_id === me?.id)
    .map((l) => (l.employee_id === me?.id ? l : { ...l, type: "On leave" }));
  const { rows: holidays } = await pool.query("SELECT day, name FROM public_holidays WHERE day BETWEEN $1 AND $2", [from, to]);
  const { rows: employees } = await pool.query(
    "SELECT id, emp_no, full_name, preferred_name, job_title, department FROM employees WHERE status = 'active' ORDER BY department NULLS LAST, lower(full_name)"
  );
  const { rows: marks } = await pool.query(
    "SELECT employee_id, to_char(day, 'YYYY-MM-DD') AS day, kind FROM roster_marks WHERE day BETWEEN $1 AND $2",
    [from, to]
  );
  res.json({ from, to, shifts: manages ? shifts : shifts.map(({ note, created_by, ...s }) => s), leave: shownLeave, holidays, employees, marks });
});

router.post("/shifts", requirePerm("roster.edit"), async (req, res) => {
  const s = shiftInput(req.body || {});
  if (!s.employee_id || !s.day) throw new HttpError(400, "Choose the staff member and the date");
  // A shift on a day replaces any OFF-DAY / leave mark there.
  const { rows } = await pool.query(
    `WITH gone AS (DELETE FROM roster_marks WHERE employee_id = $1 AND day = $2)
     INSERT INTO shifts (employee_id, day, start_time, end_time, break_mins, role, outlet, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [s.employee_id, s.day, s.start_time, s.end_time, s.break_mins, s.role, s.outlet, s.note, req.user.username]
  );
  res.status(201).json(rows[0]);
});

router.put("/shifts/:id", requirePerm("roster.edit"), async (req, res) => {
  const s = shiftInput(req.body || {});
  const { rowCount } = await pool.query(
    "UPDATE shifts SET start_time = $1, end_time = $2, break_mins = $3, role = $4, outlet = $5, note = $6 WHERE id = $7",
    [s.start_time, s.end_time, s.break_mins, s.role, s.outlet, s.note, idParam(req.params.id)]
  );
  if (!rowCount) throw new HttpError(404, "Shift not found");
  res.json({ ok: true });
});

router.delete("/shifts/:id", requirePerm("roster.edit"), async (req, res) => {
  await pool.query("DELETE FROM shifts WHERE id = $1", [idParam(req.params.id)]);
  res.status(204).end();
});

// Mark a day OFF-DAY / AL / MC / UPL. The mark replaces that person's shifts on that day.
const MARK_KINDS = ["OFFICE", "OFF", "AL", "MC", "UPL"];
router.put("/roster-marks", requirePerm("roster.edit"), async (req, res) => {
  const b = req.body || {};
  const employeeId = Number(b.employee_id) || null;
  const day = parseDate(b.day, "date");
  const kind = String(b.kind || "").toUpperCase();
  if (!employeeId || !day) throw new HttpError(400, "Choose the staff member and the date");
  if (!MARK_KINDS.includes(kind)) throw new HttpError(400, "Choose OFFICE, OFF-DAY, AL, MC or UPL");
  await pool.query(
    `WITH gone AS (DELETE FROM shifts WHERE employee_id = $1 AND day = $2)
     INSERT INTO roster_marks (employee_id, day, kind, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (employee_id, day) DO UPDATE SET kind = EXCLUDED.kind, created_by = EXCLUDED.created_by, created_at = now()`,
    [employeeId, day, kind, req.user.username]
  );
  await audit(null, req.user, "roster.mark", "employee", employeeId, { day, kind });
  res.json({ ok: true });
});

router.delete("/roster-marks", requirePerm("roster.edit"), async (req, res) => {
  const employeeId = Number(req.query.employee_id) || null;
  const day = parseDate(String(req.query.day || ""), "date");
  if (!employeeId || !day) throw new HttpError(400, "Choose the staff member and the date");
  await pool.query("DELETE FROM roster_marks WHERE employee_id = $1 AND day = $2", [employeeId, day]);
  res.status(204).end();
});

// Copy one week's roster onto another (skips anyone who already has a shift that day).
router.post("/shifts/copy-week", requirePerm("roster.edit"), async (req, res) => {
  const from = parseDate(req.body?.from, "from week");
  const to = parseDate(req.body?.to, "to week");
  if (!from || !to) throw new HttpError(400, "Choose both weeks");
  const { rowCount } = await pool.query(
    `INSERT INTO shifts (employee_id, day, start_time, end_time, break_mins, role, outlet, note, created_by)
     SELECT s.employee_id, s.day + ($2::date - $1::date), s.start_time, s.end_time, s.break_mins, s.role, s.outlet, s.note, $3
     FROM shifts s JOIN employees e ON e.id = s.employee_id AND e.status = 'active'
     WHERE s.day BETWEEN $1::date AND $1::date + 6
       AND NOT EXISTS (SELECT 1 FROM shifts x WHERE x.employee_id = s.employee_id AND x.day = s.day + ($2::date - $1::date))
       AND NOT EXISTS (SELECT 1 FROM roster_marks x WHERE x.employee_id = s.employee_id AND x.day = s.day + ($2::date - $1::date))`,
    [from, to, req.user.username]
  );
  const { rowCount: marks } = await pool.query(
    `INSERT INTO roster_marks (employee_id, day, kind, created_by)
     SELECT m.employee_id, m.day + ($2::date - $1::date), m.kind, $3
     FROM roster_marks m JOIN employees e ON e.id = m.employee_id AND e.status = 'active'
     WHERE m.day BETWEEN $1::date AND $1::date + 6
       AND NOT EXISTS (SELECT 1 FROM shifts x WHERE x.employee_id = m.employee_id AND x.day = m.day + ($2::date - $1::date))
     ON CONFLICT (employee_id, day) DO NOTHING`,
    [from, to, req.user.username]
  );
  await audit(null, req.user, "roster.copy", "roster", to, { from, to, shifts: rowCount, marks });
  res.json({ copied: rowCount + marks });
});

// ---------- attendance ----------

const ATT_SELECT = `SELECT a.*, e.full_name, e.emp_no,
    to_char(a.clock_in AT TIME ZONE '${TZ}', 'HH24:MI') AS in_time,
    to_char(a.clock_out AT TIME ZONE '${TZ}', 'HH24:MI') AS out_time,
    to_char(s.start_time, 'HH24:MI') AS shift_start, to_char(s.end_time, 'HH24:MI') AS shift_end
  FROM attendance a JOIN employees e ON e.id = a.employee_id LEFT JOIN shifts s ON s.id = a.shift_id`;

/** Work out hours, overtime, lateness and early leaving for records, all in one statement. */
async function recomputeMany(db, ids) {
  if (!ids.length) return;
  const grace = Number((await getSettings(db)).late_grace_mins) || 0;
  const mins = (col) => `(extract(hour FROM ${col}) * 60 + extract(minute FROM ${col}))`;
  await db.query(
    `UPDATE attendance a SET
       late_mins = CASE WHEN x.start_m IS NOT NULL AND x.in_m - x.start_m > $2 THEN round(x.in_m - x.start_m) ELSE 0 END,
       early_mins = CASE WHEN x.out_m IS NOT NULL AND x.end_m > x.start_m AND x.end_m - x.out_m > 0 AND x.end_m - x.out_m < 720
                         THEN round(x.end_m - x.out_m) ELSE 0 END,
       worked_hours = x.worked,
       ot_hours = CASE WHEN x.worked IS NULL THEN 0 ELSE round(GREATEST(0, x.worked - x.nh), 2) END
     FROM (SELECT a.id, COALESCE(e.normal_hours_per_day, 8) AS nh,
             ${mins(`(a.clock_in AT TIME ZONE '${TZ}')`)} AS in_m,
             ${mins(`(a.clock_out AT TIME ZONE '${TZ}')`)} AS out_m,
             ${mins("s.start_time")} AS start_m, ${mins("s.end_time")} AS end_m,
             CASE WHEN a.clock_out IS NULL THEN NULL
                  ELSE round(GREATEST(0, extract(epoch FROM a.clock_out - a.clock_in) / 3600 - a.break_mins / 60.0)::numeric, 2) END AS worked
           FROM attendance a JOIN employees e ON e.id = a.employee_id LEFT JOIN shifts s ON s.id = a.shift_id
           WHERE a.id = ANY($1::int[]) AND a.clock_in IS NOT NULL) x
     WHERE a.id = x.id`,
    [ids, grace]
  );
}
const recompute = (db, id) => recomputeMany(db, [id]);

/** Clock in, or out if already in. Used by the staff page and the kiosk. */
async function clock(db, emp, source, username) {
  const day = todayMY();
  const { rows: open } = await db.query(
    "SELECT id FROM attendance WHERE employee_id = $1 AND clock_in IS NOT NULL AND clock_out IS NULL AND clock_in > now() - interval '20 hours' ORDER BY clock_in DESC LIMIT 1",
    [emp.id]
  );
  if (open.length) {
    await db.query("UPDATE attendance SET clock_out = now(), status = 'pending' WHERE id = $1", [open[0].id]);
    await recompute(db, open[0].id);
    await audit(db, { username }, "attendance.clock_out", "employee", emp.id, { source });
    return { action: "out", ...(await db.query(`${ATT_SELECT} WHERE a.id = $1`, [open[0].id])).rows[0] };
  }
  const { rows: shift } = await db.query("SELECT id FROM shifts WHERE employee_id = $1 AND day = $2 ORDER BY start_time LIMIT 1", [emp.id, day]);
  const ph = (await db.query("SELECT 1 FROM public_holidays WHERE day = $1", [day])).rows.length > 0;
  const { rows } = await db.query(
    `INSERT INTO attendance (employee_id, day, shift_id, clock_in, day_type, status, source) VALUES ($1, $2, $3, now(), $4, 'open', $5) RETURNING id`,
    [emp.id, day, shift[0]?.id || null, ph ? "public_holiday" : "normal", source]
  );
  await recompute(db, rows[0].id);
  await audit(db, { username }, "attendance.clock_in", "employee", emp.id, { source });
  return { action: "in", ...(await db.query(`${ATT_SELECT} WHERE a.id = $1`, [rows[0].id])).rows[0] };
}

router.get("/attendance", async (req, res) => {
  if (!can(req.user.role, "attendance.approve") && !can(req.user.role, "hr.view")) throw new HttpError(403, "You don't have access to this");
  const from = parseDate(String(req.query.from || todayMY().slice(0, 8) + "01"), "from");
  const to = parseDate(String(req.query.to || todayMY()), "to");
  const params = [from, to];
  let where = "a.day BETWEEN $1 AND $2";
  if (req.query.status) {
    params.push(String(req.query.status));
    where += ` AND a.status = $${params.length}`;
  }
  if (req.query.employee_id) {
    params.push(Number(req.query.employee_id));
    where += ` AND a.employee_id = $${params.length}`;
  }
  const { rows } = await pool.query(`${ATT_SELECT} WHERE ${where} ORDER BY a.day DESC, e.full_name`, params);
  res.json(rows);
});

// Manager adds or fixes a record (missed punch, forgot to clock out...).
router.post("/attendance", requirePerm("attendance.approve"), async (req, res) => {
  const b = req.body || {};
  const employeeId = Number(b.employee_id);
  const day = parseDate(b.day, "date");
  if (!employeeId || !day) throw new HttpError(400, "Choose the staff member and the date");
  const inT = timeOf(b.in_time, "Clock in");
  const outT = b.out_time ? timeOf(b.out_time, "Clock out") : null;
  const id = await withTransaction(async (db) => {
    const { rows: shift } = await db.query("SELECT id FROM shifts WHERE employee_id = $1 AND day = $2 ORDER BY start_time LIMIT 1", [employeeId, day]);
    const { rows } = await db.query(
      `INSERT INTO attendance (employee_id, day, shift_id, clock_in, clock_out, break_mins, day_type, status, source, note)
       VALUES ($1, $2::date, $3, ($2::date::text || ' ' || $4)::timestamp AT TIME ZONE '${TZ}',
         CASE WHEN $5::text IS NULL THEN NULL ELSE ($2::date::text || ' ' || $5)::timestamp AT TIME ZONE '${TZ}' + CASE WHEN $5::time < $4::time THEN interval '1 day' ELSE interval '0' END END,
         $6, $7, CASE WHEN $5::text IS NULL THEN 'open' ELSE 'pending' END, 'manager', $8) RETURNING id`,
      [employeeId, day, shift[0]?.id || null, inT, outT, Math.max(0, Number(b.break_mins) || 0),
        ["normal", "rest_day", "public_holiday"].includes(b.day_type) ? b.day_type : "normal", textOrNull(b.note)]
    );
    await recompute(db, rows[0].id);
    await audit(db, req.user, "attendance.add", "attendance", rows[0].id, { employee_id: employeeId, day, in: inT, out: outT });
    return rows[0].id;
  });
  res.status(201).json((await pool.query(`${ATT_SELECT} WHERE a.id = $1`, [id])).rows[0]);
});

router.put("/attendance/:id", requirePerm("attendance.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM attendance WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Record not found");
    if (rows[0].payroll_run_id) throw new HttpError(400, "This day is already in a locked payroll");
    const day = rows[0].day;
    const inT = b.in_time ? timeOf(b.in_time, "Clock in") : null;
    const outT = b.out_time ? timeOf(b.out_time, "Clock out") : null;
    await db.query(
      `UPDATE attendance SET
         clock_in = COALESCE(($2::date::text || ' ' || $3)::timestamp AT TIME ZONE '${TZ}', clock_in),
         clock_out = CASE WHEN $4::text IS NULL THEN clock_out
                     ELSE ($2::date::text || ' ' || $4)::timestamp AT TIME ZONE '${TZ}' + CASE WHEN $4::time < COALESCE($3::time, (clock_in AT TIME ZONE '${TZ}')::time) THEN interval '1 day' ELSE interval '0' END END,
         break_mins = COALESCE($5, break_mins), day_type = COALESCE($6, day_type), note = COALESCE($7, note),
         status = CASE WHEN status = 'open' AND $4::text IS NOT NULL THEN 'pending' ELSE status END,
         correction = CASE WHEN $8 THEN NULL ELSE correction END
       WHERE id = $1`,
      [id, day, inT, outT, b.break_mins == null || b.break_mins === "" ? null : Math.max(0, Number(b.break_mins) || 0),
        ["normal", "rest_day", "public_holiday"].includes(b.day_type) ? b.day_type : null, textOrNull(b.note), !!b.clear_correction]
    );
    await recompute(db, id);
    await audit(db, req.user, "attendance.edit", "attendance", id, { in: inT, out: outT, day_type: b.day_type, break_mins: b.break_mins });
    return (await db.query(`${ATT_SELECT} WHERE a.id = $1`, [id])).rows[0];
  });
  res.json(out);
});

router.post("/attendance/approve", requirePerm("attendance.approve"), async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean);
  const reject = !!req.body?.reject;
  if (!ids.length) throw new HttpError(400, "Choose the records");
  const { rows } = await pool.query(
    `UPDATE attendance SET status = $2, approved_by = $3, approved_at = now(), note = COALESCE($4, note)
     WHERE id = ANY($1::int[]) AND status IN ('pending', 'approved', 'rejected') AND clock_out IS NOT NULL AND payroll_run_id IS NULL RETURNING id`,
    [ids, reject ? "rejected" : "approved", req.user.username, textOrNull(req.body?.note)]
  );
  await audit(null, req.user, reject ? "attendance.reject" : "attendance.approve", "attendance", null, { ids: rows.map((r) => r.id) });
  res.json({ updated: rows.length, skipped: ids.length - rows.length });
});

// ---------- attendance file upload ----------
// The browser reads the time clock's file (CSV or Excel) into rows; the server works out the days.

const { parseAttendance, matchEmployees } = require("../lib/attendanceImport");
const MAX_IMPORT_ROWS = 50000;

async function importPlan(db, body) {
  const rows = Array.isArray(body?.rows) ? body.rows.slice(0, MAX_IMPORT_ROWS) : [];
  const parsed = parseAttendance(rows);
  if (parsed.error) throw new HttpError(400, parsed.error);
  if (!parsed.records.length) throw new HttpError(400, "No clock-in times found in this file");
  const { rows: employees } = await db.query("SELECT id, emp_no, full_name, preferred_name, status FROM employees ORDER BY full_name");
  const remembered = (await getSettings(db)).attendance_clock_ids || {};
  const matched = matchEmployees(parsed.records, employees, remembered);
  // Choices made on screen win: { "<key from file>": employee id, or 0 to leave out }.
  const chosen = body?.map && typeof body.map === "object" ? body.map : {};
  for (const [k, v] of Object.entries(chosen)) if (k in matched) matched[k] = Number(v) && employees.some((e) => e.id === Number(v)) ? Number(v) : null;
  const days = parsed.records.map((r) => r.day).sort();
  const from = days[0], to = days[days.length - 1];
  const { rows: existing } = await db.query(
    "SELECT employee_id, day::text AS day, bool_or(payroll_run_id IS NOT NULL) AS paid FROM attendance WHERE day BETWEEN $1 AND $2 GROUP BY employee_id, day",
    [from, to]
  );
  const ex = new Map(existing.map((e) => [`${e.employee_id}|${e.day}`, e]));
  const records = parsed.records.map((r) => {
    const employee_id = matched[r.key] ?? null;
    const e = employee_id && ex.get(`${employee_id}|${r.day}`);
    return { ...r, employee_id, existing: e ? (e.paid ? "paid" : "yes") : null };
  });
  const people = [...new Map(parsed.records.map((r) => [r.key, { key: r.key, id_text: r.id_text, name: r.name, employee_id: matched[r.key] ?? null }])).values()];
  return {
    layout: parsed.layout, columns: parsed.columns, month_first: parsed.month_first, skipped: parsed.skipped, from, to, people, records,
    employees: employees.map((e) => ({ id: e.id, emp_no: e.emp_no, full_name: e.full_name, active: e.status === "active" })),
  };
}

router.post("/attendance/import/preview", requirePerm("attendance.approve"), async (req, res) => {
  res.json(await importPlan(pool, req.body));
});

// { rows, map, replace, approve, default_break_mins }
router.post("/attendance/import", requirePerm("attendance.approve"), async (req, res) => {
  const b = req.body || {};
  const replace = b.replace !== false;
  const approve = !!b.approve;
  const defaultBreak = Math.max(0, Math.min(600, Math.round(Number(b.default_break_mins) || 0)));
  const result = await withTransaction(async (db) => {
    const plan = await importPlan(db, b);
    const use = plan.records.filter((r) => r.employee_id && r.existing !== "paid" && (replace || !r.existing));
    const skipped = {
      no_staff: plan.records.filter((r) => !r.employee_id).length,
      paid: plan.records.filter((r) => r.employee_id && r.existing === "paid").length,
      kept: replace ? 0 : plan.records.filter((r) => r.employee_id && r.existing === "yes").length,
    };
    let replaced = 0;
    if (use.length && replace) {
      ({ rowCount: replaced } = await db.query(
        `DELETE FROM attendance a USING unnest($1::int[], $2::date[]) AS v(emp, day)
         WHERE a.employee_id = v.emp AND a.day = v.day AND a.payroll_run_id IS NULL`,
        [use.map((r) => r.employee_id), use.map((r) => r.day)]
      ));
    }
    let ids = [];
    if (use.length) {
      const { rows } = await db.query(
        `INSERT INTO attendance (employee_id, day, shift_id, clock_in, clock_out, break_mins, day_type, status, source, note, approved_by, approved_at)
         SELECT v.emp, v.day,
           (SELECT s.id FROM shifts s WHERE s.employee_id = v.emp AND s.day = v.day ORDER BY s.start_time LIMIT 1),
           (v.day::text || ' ' || v.tin)::timestamp AT TIME ZONE '${TZ}',
           CASE WHEN v.tout IS NULL THEN NULL
                ELSE (v.day::text || ' ' || v.tout)::timestamp AT TIME ZONE '${TZ}' + CASE WHEN v.tout::time < v.tin::time THEN interval '1 day' ELSE interval '0' END END,
           COALESCE(v.brk, (SELECT s.break_mins FROM shifts s WHERE s.employee_id = v.emp AND s.day = v.day ORDER BY s.start_time LIMIT 1), $6),
           CASE WHEN EXISTS (SELECT 1 FROM public_holidays h WHERE h.day = v.day) THEN 'public_holiday' ELSE 'normal' END,
           CASE WHEN v.tout IS NULL THEN 'open' WHEN $7 THEN 'approved' ELSE 'pending' END,
           'import', $8,
           CASE WHEN $7 AND v.tout IS NOT NULL THEN $9 END, CASE WHEN $7 AND v.tout IS NOT NULL THEN now() END
         FROM unnest($1::int[], $2::date[], $3::text[], $4::text[], $5::int[]) AS v(emp, day, tin, tout, brk)
         RETURNING id`,
        [use.map((r) => r.employee_id), use.map((r) => r.day), use.map((r) => r.in_time), use.map((r) => r.out_time), use.map((r) => r.break_mins),
          defaultBreak, approve, textOrNull(b.filename) ? `From ${text(b.filename).slice(0, 120)}` : "From time clock file", req.user.username]
      );
      ids = rows.map((r) => r.id);
      await recomputeMany(db, ids);
    }
    // Remember which file ID belongs to which staff member for next time.
    const remembered = (await getSettings(db)).attendance_clock_ids || {};
    for (const p of plan.people) if (p.employee_id) remembered[p.key] = p.employee_id;
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('attendance_clock_ids', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(remembered)]
    );
    const out = { added: ids.length, replaced, missing_out: use.filter((r) => !r.out_time).length, skipped, from: plan.from, to: plan.to };
    await audit(db, req.user, "attendance.import", "attendance", null, { file: textOrNull(b.filename), ...out, approved: approve });
    return out;
  });
  res.json(result);
});

// Kiosk: a shared tablet at the counter, logged in as a manager or cashier.
router.get("/kiosk", requirePerm("attendance.kiosk"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT e.id, e.full_name, e.preferred_name, e.emp_no, e.clock_pin IS NOT NULL AS has_pin,
            EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.clock_out IS NULL AND a.clock_in > now() - interval '20 hours') AS clocked_in
     FROM employees e WHERE e.status = 'active' ORDER BY lower(coalesce(e.preferred_name, e.full_name))`
  );
  res.json(rows);
});

router.post("/kiosk/clock", requirePerm("attendance.kiosk"), async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM employees WHERE id = $1 AND status = 'active'", [Number(req.body?.employee_id) || 0]);
  const emp = rows[0];
  if (!emp) throw new HttpError(404, "Staff member not found");
  if (!emp.clock_pin) throw new HttpError(400, "No PIN has been set for this person yet. Ask HR to set one.");
  if (!(await bcrypt.compare(text(req.body?.pin), emp.clock_pin))) {
    await audit(null, req.user, "attendance.bad_pin", "employee", emp.id, null);
    throw new HttpError(401, "Wrong PIN");
  }
  res.json(await withTransaction((db) => clock(db, emp, "kiosk", req.user.username)));
});

// ---------- leave ----------

function yearsOfService(start, onDate) {
  if (!start) return 0;
  const [y, m, d] = start.split("-").map(Number);
  const [Y, M, D] = onDate.split("-").map(Number);
  return Math.max(0, Y - y - (M < m || (M === m && D < d) ? 1 : 0));
}

/** Entitlement, taken, pending and balance per leave type for a year. */
async function leaveBalances(db, emp, year) {
  const { rows: types } = await db.query("SELECT * FROM leave_types WHERE active ORDER BY sort, id");
  const { rows: used } = await db.query(
    `SELECT leave_type_id, status, sum(days)::float AS days FROM leave_requests
     WHERE employee_id = $1 AND extract(year FROM start_date) = $2 AND status IN ('approved', 'pending') GROUP BY 1, 2`,
    [emp.id, year]
  );
  const { rows: adj } = await db.query(
    "SELECT leave_type_id, sum(days)::float AS days FROM leave_adjustments WHERE employee_id = $1 AND year = $2 GROUP BY 1",
    [emp.id, year]
  );
  const refDate = `${year}-12-31`;
  return types.map((t) => {
    let entitled = null;
    if (Array.isArray(t.entitlement)) {
      const yrs = yearsOfService(emp.start_date, `${year}-01-01`);
      const tier = [...t.entitlement].sort((a, b) => b.years - a.years).find((x) => yrs >= x.years);
      entitled = tier ? tier.days : 0;
      // Annual leave is pro-rated in the year someone joins or leaves (Employment Act s.60E(1A)).
      if (t.code.toUpperCase() === "AL") {
        const start = emp.start_date && emp.start_date > `${year}-01-01` ? emp.start_date : `${year}-01-01`;
        const end = emp.end_date && emp.end_date < refDate ? emp.end_date : refDate;
        const months = Math.max(0, (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(end.slice(5, 7)) - Number(start.slice(5, 7)) + 1);
        if (months < 12) entitled = Math.round(entitled * (months / 12) * 2) / 2;
      }
    }
    const a = adj.find((x) => x.leave_type_id === t.id)?.days || 0;
    const taken = used.find((x) => x.leave_type_id === t.id && x.status === "approved")?.days || 0;
    const pending = used.find((x) => x.leave_type_id === t.id && x.status === "pending")?.days || 0;
    return {
      leave_type_id: t.id, code: t.code, name: t.name, paid: t.paid, needs_document: t.needs_document,
      entitled, adjustments: a, taken, pending, balance: entitled == null ? null : round2(entitled + a - taken),
    };
  });
}

router.get("/leave-types", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM leave_types ORDER BY sort, id");
  res.json(rows);
});

function leaveTypeInput(b) {
  const tiers = Array.isArray(b.entitlement)
    ? b.entitlement.map((t) => ({ years: Number(t.years) || 0, days: Number(t.days) || 0 })).filter((t) => t.days >= 0)
    : null;
  return {
    code: text(b.code).toUpperCase(), name: text(b.name), paid: b.paid !== false, needs_document: !!b.needs_document,
    entitlement: tiers && tiers.length ? JSON.stringify(tiers) : null, carry_forward_max: Number(b.carry_forward_max) || 0,
    active: b.active !== false, sort: Number(b.sort) || 0,
  };
}

router.post("/leave-types", requirePerm("hr.edit"), async (req, res) => {
  const t = leaveTypeInput(req.body || {});
  if (!t.code || !t.name) throw new HttpError(400, "Code and name are required");
  const { rows } = await pool
    .query(
      "INSERT INTO leave_types (code, name, paid, needs_document, entitlement, carry_forward_max, active, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
      Object.values(t)
    )
    .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "That code is already used") : e));
  await audit(null, req.user, "leave_type.create", "leave_type", rows[0].id, t);
  res.status(201).json(rows[0]);
});

router.put("/leave-types/:id", requirePerm("hr.edit"), async (req, res) => {
  const t = leaveTypeInput(req.body || {});
  if (!t.code || !t.name) throw new HttpError(400, "Code and name are required");
  const { rows } = await pool.query(
    "UPDATE leave_types SET code=$1, name=$2, paid=$3, needs_document=$4, entitlement=$5, carry_forward_max=$6, active=$7, sort=$8 WHERE id=$9 RETURNING *",
    [...Object.values(t), idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "Leave type not found");
  await audit(null, req.user, "leave_type.update", "leave_type", rows[0].id, t);
  res.json(rows[0]);
});

router.post("/leave-adjustments", requirePerm("hr.edit"), async (req, res) => {
  const b = req.body || {};
  const days = parseNumber(b.days, "days", { required: true, allowNegative: true, decimals: 1 });
  const { rows } = await pool.query(
    "INSERT INTO leave_adjustments (employee_id, leave_type_id, year, days, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
    [Number(b.employee_id), Number(b.leave_type_id), Number(b.year) || Number(todayMY().slice(0, 4)), days, textOrNull(b.reason), req.user.username]
  );
  await audit(null, req.user, "leave.adjust", "employee", b.employee_id, { leave_type_id: b.leave_type_id, days, reason: b.reason });
  res.status(201).json(rows[0]);
});

const LEAVE_SELECT = `SELECT r.*, t.name AS type, t.code, t.paid, e.full_name, e.emp_no,
    (SELECT filename FROM documents d WHERE d.id = r.document_id) AS document_name
  FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id JOIN employees e ON e.id = r.employee_id`;

router.get("/leave-requests", async (req, res) => {
  if (!can(req.user.role, "leave.approve") && !can(req.user.role, "hr.view")) throw new HttpError(403, "You don't have access to this");
  const params = [];
  let where = "true";
  if (req.query.status) {
    params.push(String(req.query.status));
    where += ` AND r.status = $${params.length}`;
  }
  if (req.query.employee_id) {
    params.push(Number(req.query.employee_id));
    where += ` AND r.employee_id = $${params.length}`;
  }
  const { rows } = await pool.query(`${LEAVE_SELECT} WHERE ${where} ORDER BY r.status = 'pending' DESC, r.start_date DESC LIMIT 300`, params);
  res.json(rows);
});

async function createLeave(db, emp, b, username) {
  const type = (await db.query("SELECT * FROM leave_types WHERE id = $1 AND active", [Number(b.leave_type_id) || 0])).rows[0];
  if (!type) throw new HttpError(400, "Choose the type of leave");
  const start = parseDate(b.start_date, "start date");
  const end = parseDate(b.end_date || b.start_date, "end date");
  if (!start || !end || end < start) throw new HttpError(400, "Check the dates");
  if (start.slice(0, 4) !== end.slice(0, 4)) throw new HttpError(400, "Please split leave that crosses into the next year");
  const halfDay = !!b.half_day && start === end;
  let days = parseNumber(b.days, "days", { decimals: 1 });
  if (days == null) {
    const { rows } = await db.query(
      "SELECT count(*)::int AS n FROM generate_series($1::date, $2::date, '1 day') d WHERE d::date NOT IN (SELECT day FROM public_holidays)",
      [start, end]
    );
    days = halfDay ? 0.5 : rows[0].n;
  }
  if (!(days > 0)) throw new HttpError(400, "The leave must be at least half a day");
  const overlap = await db.query(
    "SELECT 1 FROM leave_requests WHERE employee_id = $1 AND status IN ('pending','approved') AND start_date <= $3 AND end_date >= $2",
    [emp.id, start, end]
  );
  if (overlap.rows.length) throw new HttpError(409, "There is already leave booked on these dates");
  const docId = Number(b.document_id) || null;
  const { rows } = await db.query(
    `INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, half_day, days, reason, document_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [emp.id, type.id, start, end, halfDay, days, textOrNull(b.reason), docId, username]
  );
  await audit(db, { username }, "leave.request", "leave", rows[0].id, { employee_id: emp.id, type: type.code, start, end, days });
  return (await db.query(`${LEAVE_SELECT} WHERE r.id = $1`, [rows[0].id])).rows[0];
}

router.post("/leave-requests", requirePerm("hr.edit"), async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM employees WHERE id = $1", [Number(req.body?.employee_id) || 0]);
  if (!rows.length) throw new HttpError(400, "Choose the staff member");
  res.status(201).json(await withTransaction((db) => createLeave(db, rows[0], req.body || {}, req.user.username)));
});

router.post("/leave-requests/:id/decide", requirePerm("leave.approve"), async (req, res) => {
  const id = idParam(req.params.id);
  const approve = req.body?.decision === "approve";
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query(`${LEAVE_SELECT} WHERE r.id = $1 FOR UPDATE OF r`, [id]);
    const r = rows[0];
    if (!r) throw new HttpError(404, "Leave request not found");
    if (r.status !== "pending" && !(r.status === "approved" && !approve)) throw new HttpError(400, "This request has already been decided");
    const emp = (await db.query("SELECT * FROM employees WHERE id = $1", [r.employee_id])).rows[0];
    if (emp.user_id && emp.user_id === req.user.sub && req.user.role !== "admin") throw new HttpError(403, "Someone else has to approve your own leave");
    if (approve) {
      const bal = (await leaveBalances(db, emp, Number(r.start_date.slice(0, 4)))).find((b) => b.leave_type_id === r.leave_type_id);
      if (bal && bal.balance != null && bal.balance < r.days && !req.body?.allow_over) {
        throw new HttpError(400, `Only ${bal.balance} day(s) left of ${bal.name}. Tick "approve anyway" to go over.`);
      }
    }
    await db.query("UPDATE leave_requests SET status = $1, decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $4", [
      approve ? "approved" : "rejected", req.user.username, textOrNull(req.body?.note), id,
    ]);
    await audit(db, req.user, approve ? "leave.approve" : "leave.reject", "leave", id, { employee: r.full_name, days: r.days, note: req.body?.note });
    return (await db.query(`${LEAVE_SELECT} WHERE r.id = $1`, [id])).rows[0];
  });
  res.json(out);
});

router.post("/leave-requests/:id/cancel", async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("SELECT r.*, e.user_id FROM leave_requests r JOIN employees e ON e.id = r.employee_id WHERE r.id = $1", [id]);
  const r = rows[0];
  if (!r) throw new HttpError(404, "Leave request not found");
  const own = r.user_id === req.user.sub && r.status === "pending";
  if (!own && !can(req.user.role, "hr.edit")) throw new HttpError(403, "You can only cancel your own request while it is waiting");
  await pool.query("UPDATE leave_requests SET status = 'cancelled', decided_by = $1, decided_at = now() WHERE id = $2", [req.user.username, id]);
  await audit(null, req.user, "leave.cancel", "leave", id, null);
  res.json({ ok: true });
});

// ---------- the staff member's own page ----------

router.get("/me", async (req, res) => {
  const emp = await myEmployee(req, { required: false });
  if (!emp) return res.json({ linked: false });
  const today = todayMY();
  const { rows: shifts } = await pool.query(
    `SELECT day, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time, break_mins, role, note
     FROM shifts WHERE employee_id = $1 AND day BETWEEN $2::date AND $2::date + 13 ORDER BY day, start_time`,
    [emp.id, today]
  );
  const { rows: attendance } = can(req.user.role, "me.more")
    ? await pool.query(`${ATT_SELECT} WHERE a.employee_id = $1 AND a.day > $2::date - 31 ORDER BY a.day DESC, a.clock_in DESC`, [emp.id, today])
    : { rows: [] };
  const { rows: leave } = await pool.query(`${LEAVE_SELECT} WHERE r.employee_id = $1 ORDER BY r.start_date DESC LIMIT 30`, [emp.id]);
  const clockedIn = attendance.find((a) => a.clock_in && !a.clock_out && a.status === "open");
  res.json({
    linked: true,
    employee: {
      id: emp.id, emp_no: emp.emp_no, full_name: emp.full_name, preferred_name: emp.preferred_name, job_title: emp.job_title, department: emp.department,
      start_date: emp.start_date, phone: emp.phone, email: emp.email,
      ...(can(req.user.role, "me.payslips") ? { bank_name: emp.bank_name, bank_account: emp.bank_account ? "••••" + emp.bank_account.slice(-4) : null } : {}),
    },
    today, clocked_in: clockedIn || null, shifts, attendance, leave,
    balances: await leaveBalances(pool, emp, Number(today.slice(0, 4))),
    leave_types: (await pool.query("SELECT id, name, needs_document FROM leave_types WHERE active ORDER BY sort, id")).rows,
  });
});

router.post("/me/clock", requirePerm("me.more"), async (req, res) => {
  const emp = await myEmployee(req);
  if (emp.status !== "active") throw new HttpError(403, "Your staff record is not active");
  res.json(await withTransaction((db) => clock(db, emp, "self", req.user.username)));
});

router.post("/me/leave", async (req, res) => {
  const emp = await myEmployee(req);
  const b = req.body || {};
  if (b.document_id) {
    const ok = await pool.query("SELECT 1 FROM documents WHERE id = $1 AND employee_id = $2", [Number(b.document_id), emp.id]);
    if (!ok.rows.length) throw new HttpError(400, "That file isn't yours");
  }
  res.status(201).json(await withTransaction((db) => createLeave(db, emp, { ...b, days: undefined }, req.user.username)));
});

router.post("/me/attendance/:id/correction", requirePerm("me.more"), async (req, res) => {
  const emp = await myEmployee(req);
  const id = idParam(req.params.id);
  const b = req.body || {};
  const reason = text(b.reason);
  if (!reason) throw new HttpError(400, "Say what needs correcting and why");
  const correction = { in_time: b.in_time ? timeOf(b.in_time, "Clock in") : null, out_time: b.out_time ? timeOf(b.out_time, "Clock out") : null, reason, at: new Date().toISOString() };
  const { rowCount } = await pool.query(
    "UPDATE attendance SET correction = $1, status = CASE WHEN status = 'approved' THEN 'pending' ELSE status END WHERE id = $2 AND employee_id = $3 AND payroll_run_id IS NULL",
    [JSON.stringify(correction), id, emp.id]
  );
  if (!rowCount) throw new HttpError(404, "Record not found or already paid");
  await audit(null, req.user, "attendance.correction_request", "attendance", id, correction);
  res.json({ ok: true });
});

module.exports = router;
module.exports.leaveBalances = leaveBalances;
module.exports.todayMY = todayMY;
