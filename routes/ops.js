// Outlet operations: equipment & maintenance, opening/closing/cleaning checklists, temperature logs,
// incidents and staff training records.
const crypto = require("crypto");
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, can, requirePerm, audit, idParam } = require("../lib/core");
const { todayMY } = require("./hr");

const router = express.Router();
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

// ---------- photos / quotations ----------

router.post("/ops-files", requirePerm("ops.log"), express.raw({ type: () => true, limit: 10 * 1024 * 1024 }), async (req, res) => {
  const mime = (req.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(mime)) throw new HttpError(400, "Please upload a PDF or a photo");
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "The file is empty");
  let filename = "upload";
  try {
    filename = decodeURIComponent(req.get("x-filename") || "upload").slice(0, 200);
  } catch {}
  const sha = crypto.createHash("sha256").update(req.body).digest("hex");
  const { rows } = await pool.query(
    "INSERT INTO documents (filename, mime, size, sha256, data, uploaded_by, ops) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id, filename",
    [filename, mime, req.body.length, sha, req.body, req.user.username]
  );
  res.status(201).json(rows[0]);
});

router.get("/ops-files/:id", requirePerm("ops.log"), async (req, res) => {
  const { rows } = await pool.query("SELECT filename, mime, data FROM documents WHERE id = $1 AND ops", [idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "File not found");
  res.set("Content-Type", rows[0].mime);
  res.set("Content-Disposition", `inline; filename="${encodeURIComponent(rows[0].filename)}"`);
  res.send(rows[0].data);
});

// ---------- equipment ----------

function equipmentInput(b) {
  const f = {
    name: b.name === undefined ? undefined : text(b.name),
    category: b.category === undefined ? undefined : textOrNull(b.category),
    serial_no: b.serial_no === undefined ? undefined : textOrNull(b.serial_no),
    location: b.location === undefined ? undefined : textOrNull(b.location),
    supplier_id: b.supplier_id === undefined ? undefined : Number(b.supplier_id) || null,
    purchase_date: parseDate(b.purchase_date, "purchase date"),
    warranty_until: parseDate(b.warranty_until, "warranty date"),
    cost: parseNumber(b.cost, "cost"),
    status: b.status === undefined ? undefined : ["working", "broken", "retired"].includes(b.status) ? b.status : "working",
    service_every_days: b.service_every_days === undefined ? undefined : Number(b.service_every_days) || null,
    next_service_date: parseDate(b.next_service_date, "next service date"),
    assigned_to: b.assigned_to === undefined ? undefined : textOrNull(b.assigned_to),
    notes: b.notes === undefined ? undefined : textOrNull(b.notes),
  };
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
  if (f.name === "") throw new HttpError(400, "Name is required");
  return f;
}

router.get("/equipment", requirePerm("ops.log"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT e.*, s.name AS supplier_name,
       (SELECT count(*)::int FROM maintenance_logs m WHERE m.equipment_id = e.id AND m.status = 'open') AS open_jobs,
       e.next_service_date IS NOT NULL AND e.next_service_date <= current_date + 7 AND e.status <> 'retired' AS service_due
     FROM equipment e LEFT JOIN suppliers s ON s.id = e.supplier_id
     ORDER BY e.status = 'retired', lower(e.name)`
  );
  res.json(rows);
});

router.get("/equipment/:id", requirePerm("ops.log"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("SELECT e.*, s.name AS supplier_name FROM equipment e LEFT JOIN suppliers s ON s.id = e.supplier_id WHERE e.id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Equipment not found");
  const { rows: logs } = await pool.query(
    "SELECT m.*, d.filename AS document_name FROM maintenance_logs m LEFT JOIN documents d ON d.id = m.document_id WHERE m.equipment_id = $1 ORDER BY m.reported_at DESC",
    [id]
  );
  res.json({ ...rows[0], logs });
});

router.post("/equipment", requirePerm("ops.manage"), async (req, res) => {
  const f = equipmentInput(req.body || {});
  if (!f.name) throw new HttpError(400, "Name is required");
  if (f.service_every_days && !f.next_service_date) {
    const { rows } = await pool.query("SELECT (current_date + $1::int)::date AS d", [f.service_every_days]);
    f.next_service_date = rows[0].d;
  }
  const keys = Object.keys(f);
  const { rows } = await pool.query(`INSERT INTO equipment (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(f));
  await audit(null, req.user, "equipment.create", "equipment", rows[0].id, { name: rows[0].name });
  res.status(201).json(rows[0]);
});

router.put("/equipment/:id", requirePerm("ops.manage"), async (req, res) => {
  const f = equipmentInput(req.body || {});
  const keys = Object.keys(f);
  if (!keys.length) throw new HttpError(400, "Nothing to update");
  const { rows } = await pool.query(
    `UPDATE equipment SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1} RETURNING *`,
    [...Object.values(f), idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "Equipment not found");
  await audit(null, req.user, "equipment.update", "equipment", rows[0].id, f);
  res.json(rows[0]);
});

// Anyone can report a breakdown; managers log services and close jobs.
router.post("/equipment/:id/logs", requirePerm("ops.log"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const kind = ["service", "breakdown", "repair"].includes(b.kind) ? b.kind : "breakdown";
  if (kind !== "breakdown" && !can(req.user.role, "ops.manage")) throw new HttpError(403, "Only a manager can log a service or repair");
  const description = text(b.description);
  if (!description) throw new HttpError(400, "Describe the problem or the work");
  const out = await withTransaction(async (db) => {
    const { rows: eq } = await db.query("SELECT * FROM equipment WHERE id = $1 FOR UPDATE", [id]);
    if (!eq.length) throw new HttpError(404, "Equipment not found");
    const done = kind === "service" || !!b.done;
    const { rows } = await db.query(
      `INSERT INTO maintenance_logs (equipment_id, kind, status, description, vendor, quote_amount, cost, downtime_hours, resolution, document_id, reported_by, resolved_by, resolved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, kind, done ? "done" : "open", description, textOrNull(b.vendor), parseNumber(b.quote_amount, "quotation") ?? null, parseNumber(b.cost, "cost") ?? null,
        parseNumber(b.downtime_hours, "downtime") ?? null, textOrNull(b.resolution), Number(b.document_id) || null, req.user.username,
        done ? req.user.username : null, done ? new Date() : null]
    );
    if (kind === "breakdown") await db.query("UPDATE equipment SET status = 'broken' WHERE id = $1 AND status = 'working'", [id]);
    if (kind === "service" && eq[0].service_every_days) await db.query("UPDATE equipment SET next_service_date = current_date + service_every_days WHERE id = $1", [id]);
    await audit(db, req.user, `equipment.${kind}`, "equipment", id, { description });
    return rows[0];
  });
  res.status(201).json(out);
});

router.put("/maintenance/:id", requirePerm("ops.manage"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE maintenance_logs SET vendor = COALESCE($2, vendor), quote_amount = COALESCE($3, quote_amount), cost = COALESCE($4, cost),
         downtime_hours = COALESCE($5, downtime_hours), resolution = COALESCE($6, resolution),
         status = CASE WHEN $7 THEN 'done' ELSE status END,
         resolved_by = CASE WHEN $7 AND resolved_by IS NULL THEN $8 ELSE resolved_by END,
         resolved_at = CASE WHEN $7 AND resolved_at IS NULL THEN now() ELSE resolved_at END
       WHERE id = $1 RETURNING *`,
      [id, textOrNull(b.vendor), parseNumber(b.quote_amount, "quotation") ?? null, parseNumber(b.cost, "cost") ?? null, parseNumber(b.downtime_hours, "downtime") ?? null,
        textOrNull(b.resolution), !!b.done, req.user.username]
    );
    if (!rows.length) throw new HttpError(404, "Job not found");
    if (b.done) {
      const open = await db.query("SELECT 1 FROM maintenance_logs WHERE equipment_id = $1 AND status = 'open' AND kind <> 'service'", [rows[0].equipment_id]);
      if (!open.rows.length) await db.query("UPDATE equipment SET status = 'working' WHERE id = $1 AND status = 'broken'", [rows[0].equipment_id]);
    }
    await audit(db, req.user, "maintenance.update", "maintenance", id, b);
    return rows[0];
  });
  res.json(out);
});

// ---------- checklists ----------

const dueOn = (t, day) => {
  if (t.frequency === "daily") return true;
  const d = new Date(day + "T00:00:00Z");
  if (t.frequency === "weekly") return d.getUTCDay() === 1; // Mondays
  return d.getUTCDate() === 1; // first of the month
};

router.get("/checklists", requirePerm("ops.log"), async (req, res) => {
  const day = parseDate(String(req.query.day || todayMY()), "date");
  const { rows: templates } = await pool.query("SELECT * FROM checklist_templates ORDER BY active DESC, sort, id");
  const { rows: runs } = await pool.query(
    `SELECT r.*, t.name, t.kind, t.area FROM checklist_runs r JOIN checklist_templates t ON t.id = r.template_id
     WHERE r.day BETWEEN $1::date - 6 AND $1::date ORDER BY r.day DESC, t.sort`,
    [day]
  );
  const today = templates.filter((t) => t.active && (dueOn(t, day) || runs.some((r) => r.template_id === t.id && r.day === day))).map((t) => ({
    template: t, run: runs.find((r) => r.template_id === t.id && r.day === day) || null,
  }));
  res.json({ day, today, recent: runs.filter((r) => r.day !== day), templates });
});

router.post("/checklists/:templateId/run", requirePerm("ops.log"), async (req, res) => {
  const templateId = idParam(req.params.templateId);
  const b = req.body || {};
  const day = parseDate(b.day || todayMY(), "date");
  const out = await withTransaction(async (db) => {
    const { rows: t } = await db.query("SELECT * FROM checklist_templates WHERE id = $1", [templateId]);
    if (!t.length) throw new HttpError(404, "Checklist not found");
    const { rows: existing } = await db.query("SELECT * FROM checklist_runs WHERE template_id = $1 AND day = $2 FOR UPDATE", [templateId, day]);
    if (existing[0]?.status === "verified") throw new HttpError(400, "This checklist has been checked by a manager and is closed");
    const given = Array.isArray(b.items) ? b.items : [];
    const items = t[0].items.map((txt, i) => ({ text: txt, done: !!given[i]?.done, note: textOrNull(given[i]?.note) }));
    const complete = items.every((i) => i.done || i.note);
    const status = b.finish && complete ? "done" : "in_progress";
    if (b.finish && !complete) throw new HttpError(400, "Tick every item, or write a note on any that couldn't be done");
    const params = [templateId, day, JSON.stringify(items), status, status === "done" ? req.user.username : null, textOrNull(b.note)];
    const { rows } = existing.length
      ? await db.query(
          `UPDATE checklist_runs SET items = $3, status = $4, completed_by = COALESCE($5, completed_by), completed_at = CASE WHEN $4 = 'done' THEN now() ELSE completed_at END,
             note = COALESCE($6, note) WHERE template_id = $1 AND day = $2 RETURNING *`,
          params
        )
      : await db.query(
          `INSERT INTO checklist_runs (template_id, day, items, status, completed_by, completed_at, note)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 = 'done' THEN now() END, $6) RETURNING *`,
          params
        );
    if (status === "done") await audit(db, req.user, "checklist.done", "checklist", rows[0].id, { name: t[0].name, day });
    return rows[0];
  });
  res.json(out);
});

router.post("/checklist-runs/:id/verify", requirePerm("ops.manage"), async (req, res) => {
  const { rows } = await pool.query(
    "UPDATE checklist_runs SET status = 'verified', verified_by = $2, verified_at = now(), note = COALESCE($3, note) WHERE id = $1 AND status = 'done' RETURNING *",
    [idParam(req.params.id), req.user.username, textOrNull(req.body?.note)]
  );
  if (!rows.length) throw new HttpError(400, "Only a finished checklist can be checked");
  await audit(null, req.user, "checklist.verify", "checklist", rows[0].id, null);
  res.json(rows[0]);
});

function templateInput(b) {
  const items = (Array.isArray(b.items) ? b.items : String(b.items || "").split("\n")).map(text).filter(Boolean);
  if (!text(b.name)) throw new HttpError(400, "Name is required");
  if (!items.length) throw new HttpError(400, "Add at least one item");
  return [text(b.name), ["opening", "closing", "cleaning", "prep", "other"].includes(b.kind) ? b.kind : "other", textOrNull(b.area),
    ["daily", "weekly", "monthly"].includes(b.frequency) ? b.frequency : "daily", JSON.stringify(items), b.active !== false, Number(b.sort) || 0];
}

router.post("/checklist-templates", requirePerm("ops.manage"), async (req, res) => {
  const { rows } = await pool.query(
    "INSERT INTO checklist_templates (name, kind, area, frequency, items, active, sort) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    templateInput(req.body || {})
  );
  await audit(null, req.user, "checklist_template.create", "checklist_template", rows[0].id, { name: rows[0].name });
  res.status(201).json(rows[0]);
});

router.put("/checklist-templates/:id", requirePerm("ops.manage"), async (req, res) => {
  const { rows } = await pool.query(
    "UPDATE checklist_templates SET name=$1, kind=$2, area=$3, frequency=$4, items=$5, active=$6, sort=$7 WHERE id=$8 RETURNING *",
    [...templateInput(req.body || {}), idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "Checklist not found");
  await audit(null, req.user, "checklist_template.update", "checklist_template", rows[0].id, { name: rows[0].name });
  res.json(rows[0]);
});

// ---------- temperatures ----------

router.get("/temps", requirePerm("ops.log"), async (req, res) => {
  const { rows: units } = await pool.query(
    `SELECT u.*, l.reading_c AS last_reading, l.logged_at AS last_logged_at, l.in_range AS last_in_range
     FROM temp_units u LEFT JOIN LATERAL (SELECT * FROM temp_logs x WHERE x.unit_id = u.id ORDER BY logged_at DESC LIMIT 1) l ON true
     ORDER BY u.active DESC, lower(u.name)`
  );
  const days = Math.min(90, Number(req.query.days) || 7);
  const { rows: logs } = await pool.query(
    `SELECT l.*, u.name AS unit, to_char(l.logged_at AT TIME ZONE 'Asia/Kuala_Lumpur', 'YYYY-MM-DD HH24:MI') AS at
     FROM temp_logs l JOIN temp_units u ON u.id = l.unit_id WHERE l.logged_at > now() - make_interval(days => $1) ORDER BY l.logged_at DESC`,
    [days]
  );
  res.json({ units, logs });
});

router.post("/temp-units", requirePerm("ops.manage"), async (req, res) => {
  const b = req.body || {};
  if (!text(b.name)) throw new HttpError(400, "Name is required");
  const kind = ["chiller", "freezer", "hot_holding", "other"].includes(b.kind) ? b.kind : "chiller";
  const dflt = { chiller: [0, 5], freezer: [-25, -18], hot_holding: [63, 90], other: [null, null] }[kind];
  const min = b.min_c === "" || b.min_c == null ? dflt[0] : parseNumber(b.min_c, "lowest", { allowNegative: true, decimals: 1 });
  const max = b.max_c === "" || b.max_c == null ? dflt[1] : parseNumber(b.max_c, "highest", { allowNegative: true, decimals: 1 });
  const { rows } = await pool.query(
    b.id
      ? "UPDATE temp_units SET name=$1, kind=$2, min_c=$3, max_c=$4, equipment_id=$5, active=$6 WHERE id=$7 RETURNING *"
      : "INSERT INTO temp_units (name, kind, min_c, max_c, equipment_id, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
    [text(b.name), kind, min, max, Number(b.equipment_id) || null, b.active !== false, ...(b.id ? [Number(b.id)] : [])]
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  res.status(b.id ? 200 : 201).json(rows[0]);
});

router.post("/temp-logs", requirePerm("ops.log"), async (req, res) => {
  const b = req.body || {};
  const { rows: u } = await pool.query("SELECT * FROM temp_units WHERE id = $1 AND active", [Number(b.unit_id) || 0]);
  if (!u.length) throw new HttpError(400, "Choose the fridge or freezer");
  const reading = parseNumber(b.reading_c, "temperature", { required: true, allowNegative: true, decimals: 1 });
  const inRange = (u[0].min_c == null || reading >= u[0].min_c) && (u[0].max_c == null || reading <= u[0].max_c);
  const action = textOrNull(b.action);
  if (!inRange && !action) throw new HttpError(400, `${reading}°C is outside ${u[0].min_c ?? "–"} to ${u[0].max_c ?? "–"}°C. Write what you did about it (e.g. moved food, called repair, re-checked).`);
  const { rows } = await pool.query(
    "INSERT INTO temp_logs (unit_id, reading_c, in_range, action, logged_by) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [u[0].id, reading, inRange, action, req.user.username]
  );
  if (!inRange) await audit(null, req.user, "temperature.out_of_range", "temp_unit", u[0].id, { reading, action });
  res.status(201).json(rows[0]);
});

router.post("/temp-logs/:id/resolve", requirePerm("ops.manage"), async (req, res) => {
  const { rows } = await pool.query(
    "UPDATE temp_logs SET resolved_by = $2, resolved_at = now(), action = COALESCE(action, '') || CASE WHEN $3::text IS NULL THEN '' ELSE ' / ' || $3 END WHERE id = $1 RETURNING *",
    [idParam(req.params.id), req.user.username, textOrNull(req.body?.note)]
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  res.json(rows[0]);
});

// ---------- incidents ----------

router.get("/incidents", requirePerm("ops.log"), async (req, res) => {
  const mine = !can(req.user.role, "ops.manage");
  const { rows } = await pool.query(
    `SELECT i.*, e.full_name AS employee_name FROM incidents i LEFT JOIN employees e ON e.id = i.employee_id
     WHERE ($1 = false OR i.reported_by = $2) ORDER BY i.status = 'open' DESC, i.occurred_at DESC LIMIT 300`,
    [mine, req.user.username]
  );
  res.json(rows);
});

router.post("/incidents", requirePerm("ops.log"), async (req, res) => {
  const b = req.body || {};
  const description = text(b.description);
  if (!description) throw new HttpError(400, "Describe what happened");
  const kind = ["customer", "safety", "food_safety", "equipment", "operational"].includes(b.kind) ? b.kind : "operational";
  const { rows } = await pool.query(
    "INSERT INTO incidents (kind, description, employee_id, reported_by, action) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [kind, description, can(req.user.role, "ops.manage") ? Number(b.employee_id) || null : null, req.user.username, textOrNull(b.action)]
  );
  await audit(null, req.user, "incident.report", "incident", rows[0].id, { kind });
  res.status(201).json(rows[0]);
});

router.put("/incidents/:id", requirePerm("ops.manage"), async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query(
    `UPDATE incidents SET action = COALESCE($2, action), employee_id = CASE WHEN $3::int IS NULL AND NOT $5 THEN employee_id ELSE $3 END,
       status = CASE WHEN $4 THEN 'closed' ELSE status END, closed_by = CASE WHEN $4 THEN $6 ELSE closed_by END, closed_at = CASE WHEN $4 THEN now() ELSE closed_at END
     WHERE id = $1 RETURNING *`,
    [idParam(req.params.id), textOrNull(b.action), Number(b.employee_id) || null, !!b.close, b.employee_id === "" || b.employee_id === null, req.user.username]
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  await audit(null, req.user, b.close ? "incident.close" : "incident.update", "incident", rows[0].id, { action: b.action });
  res.json(rows[0]);
});

// ---------- training ----------

router.get("/training", requirePerm("hr.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.*, e.full_name FROM training_records t JOIN employees e ON e.id = t.employee_id
     WHERE e.status = 'active' ORDER BY lower(e.full_name), t.completed_on DESC`
  );
  res.json(rows);
});

router.post("/training", requirePerm("training.edit"), async (req, res) => {
  const b = req.body || {};
  const skill = text(b.skill);
  if (!skill || !Number(b.employee_id)) throw new HttpError(400, "Choose the staff member and the training");
  const { rows } = await pool.query(
    "INSERT INTO training_records (employee_id, skill, completed_on, expires_on, note, recorded_by) VALUES ($1,$2,COALESCE($3::date, current_date),$4,$5,$6) RETURNING *",
    [Number(b.employee_id), skill, parseDate(b.completed_on, "date") || null, parseDate(b.expires_on, "expiry") || null, textOrNull(b.note), req.user.username]
  );
  await audit(null, req.user, "training.add", "employee", b.employee_id, { skill });
  res.status(201).json(rows[0]);
});

router.delete("/training/:id", requirePerm("training.edit"), async (req, res) => {
  await pool.query("DELETE FROM training_records WHERE id = $1", [idParam(req.params.id)]);
  await audit(null, req.user, "training.delete", "training", req.params.id, null);
  res.status(204).end();
});

/** Counts for the dashboard. */
async function opsAlerts(db = pool) {
  const day = todayMY();
  const [{ rows: t }, { rows: runs }, { rows }] = await Promise.all([
    db.query("SELECT * FROM checklist_templates WHERE active"),
    db.query("SELECT template_id, status FROM checklist_runs WHERE day = $1", [day]),
    db.query(
    `SELECT (SELECT count(*)::int FROM equipment WHERE status <> 'retired' AND next_service_date <= current_date + 7) AS service_due,
            (SELECT count(*)::int FROM equipment WHERE status = 'broken') AS broken,
            (SELECT count(*)::int FROM temp_logs WHERE NOT in_range AND resolved_at IS NULL AND logged_at > now() - interval '7 days') AS temp_alerts,
            (SELECT count(*)::int FROM incidents WHERE status = 'open') AS open_incidents,
            (SELECT count(*)::int FROM feedback WHERE kind = 'complaint' AND status = 'open') AS open_complaints,
            (SELECT count(*)::int FROM attendance WHERE clock_out IS NULL AND clock_in < now() - interval '14 hours') AS missing_clockouts`
  ),
  ]);
  const due = t.filter((x) => dueOn(x, day));
  return { ...rows[0], checklists_due: due.length, checklists_done: due.filter((x) => runs.some((r) => r.template_id === x.id && r.status !== "in_progress")).length };
}

module.exports = router;
module.exports.opsAlerts = opsAlerts;
