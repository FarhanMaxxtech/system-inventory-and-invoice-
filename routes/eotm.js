// Employee of the Month: scores from evidence already in the system, manager review, staff correction
// requests, tie-breaks, approval and history.
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");
const { periodRange } = require("./payroll");

const router = express.Router();
const CATS = {
  attendance: "Attendance & punctuality",
  service: "Customer service",
  teamwork: "Teamwork & attitude",
  quality: "Work quality & SOP",
  productivity: "Productivity & reliability",
  initiative: "Initiative & improvement",
  manager: "Manager review",
};
const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));

/** Work out the evidence-based part of each category for one person and month. Null = no evidence yet (manager scores it). */
async function autoScores(db, emp, range) {
  const out = {};
  const { rows: att } = await db.query(
    `SELECT day, late_mins, clock_out IS NULL AS missed_out, status FROM attendance WHERE employee_id = $1 AND day BETWEEN $2 AND $3 AND status IN ('approved','pending','open')`,
    [emp.id, range.start, range.end]
  );
  // Rostered days with no attendance and no approved/pending leave count as absences. Approved leave is never held against anyone.
  const { rows: absent } = await db.query(
    `SELECT count(*)::int AS n FROM shifts s WHERE s.employee_id = $1 AND s.day BETWEEN $2 AND least($3::date, current_date - 1)
       AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = s.employee_id AND a.day = s.day)
       AND NOT EXISTS (SELECT 1 FROM leave_requests l WHERE l.employee_id = s.employee_id AND l.status IN ('approved','pending') AND s.day BETWEEN l.start_date AND l.end_date)
       AND s.day NOT IN (SELECT day FROM public_holidays)`,
    [emp.id, range.start, range.end]
  );
  const { rows: rostered } = await db.query("SELECT count(*)::int AS n FROM shifts WHERE employee_id = $1 AND day BETWEEN $2 AND least($3::date, current_date - 1)", [emp.id, range.start, range.end]);
  if (att.length) {
    const onTime = att.filter((a) => !a.late_mins).length;
    const missed = att.filter((a) => a.missed_out).length;
    const score = (100 * onTime) / att.length - 5 * missed - 10 * absent[0].n;
    out.attendance = { score: clamp(score), evidence: `${att.length} day(s) worked, ${att.length - onTime} late, ${missed} missed clock-out(s), ${absent[0].n} unexplained absence(s). Approved leave not counted against.` };
  } else out.attendance = { score: null, evidence: "No attendance this month" };

  const { rows: fb } = await db.query(
    `SELECT kind, rating, verified FROM feedback WHERE employee_id = $1 AND created_at::date BETWEEN $2 AND $3`,
    [emp.id, range.start, range.end]
  );
  if (fb.length) {
    const comp = fb.filter((f) => f.kind === "compliment").length;
    const compl = fb.filter((f) => f.kind === "complaint").length;
    const rated = fb.filter((f) => f.rating);
    const avg = rated.length ? rated.reduce((s, f) => s + f.rating, 0) / rated.length : null;
    const base = avg != null ? avg * 20 : 70;
    out.service = { score: clamp(base + 8 * comp - 15 * compl), evidence: `${comp} compliment(s), ${compl} complaint(s)${avg != null ? `, average ${round2(avg)} stars` : ""} naming this person` };
  } else out.service = { score: null, evidence: "No customer feedback naming this person" };

  const { rows: noms } = await db.query("SELECT count(*)::int AS n FROM eotm_nominations WHERE nominee_id = $1 AND period = $2", [emp.id, range.period]);
  out.teamwork = noms[0].n
    ? { score: clamp(60 + 10 * noms[0].n), evidence: `${noms[0].n} nomination(s) from colleagues` }
    : { score: null, evidence: "No colleague nominations" };

  const username = emp.username;
  const { rows: chk } = await db.query(
    "SELECT count(*)::int AS n FROM checklist_runs WHERE completed_by = $1 AND day BETWEEN $2 AND $3 AND status IN ('done','verified')",
    [username || "", range.start, range.end]
  );
  const { rows: inc } = await db.query(
    "SELECT count(*)::int AS n FROM incidents WHERE employee_id = $1 AND occurred_at::date BETWEEN $2 AND $3 AND kind IN ('food_safety','safety','customer','operational')",
    [emp.id, range.start, range.end]
  );
  out.quality = chk[0].n || inc[0].n
    ? { score: clamp(70 + 3 * chk[0].n - 15 * inc[0].n), evidence: `${chk[0].n} checklist(s) completed, ${inc[0].n} incident(s) involving this person` }
    : { score: null, evidence: "No checklists or incidents recorded" };

  out.productivity = rostered[0].n
    ? { score: clamp((100 * Math.min(att.length, rostered[0].n)) / rostered[0].n), evidence: `${Math.min(att.length, rostered[0].n)} of ${rostered[0].n} rostered shift(s) worked` }
    : { score: null, evidence: "No roster this month" };

  const { rows: tr } = await db.query("SELECT count(*)::int AS n FROM training_records WHERE employee_id = $1 AND completed_on BETWEEN $2 AND $3", [emp.id, range.start, range.end]);
  out.initiative = tr[0].n ? { score: clamp(60 + 20 * tr[0].n), evidence: `${tr[0].n} training(s) completed` } : { score: null, evidence: "No training recorded" };
  out.manager = { score: null, evidence: "Manager to score with a written reason" };
  return out;
}

/** Weighted total over categories that have a score; missing ones are flagged. */
function total(auto, manual, weights) {
  let sum = 0, w = 0;
  const missing = [];
  for (const k of Object.keys(CATS)) {
    const s = manual[k]?.score ?? auto[k]?.score;
    const wt = Number(weights[k]) || 0;
    if (s == null) {
      if (wt) missing.push(CATS[k]);
      continue;
    }
    sum += s * wt;
    w += wt;
  }
  return { total: w ? round2(sum / w) : null, missing };
}

async function rescore(db, period, { only } = {}) {
  const range = { ...periodRange(period.period), period: period.period };
  const s = await getSettings(db);
  const minDays = Number(s.eotm_min_service_days) || 0;
  const { rows: emps } = await db.query(
    `SELECT e.*, u.username FROM employees e LEFT JOIN users u ON u.id = e.user_id
     WHERE (e.start_date IS NULL OR e.start_date <= $2) AND (e.end_date IS NULL OR e.end_date >= $1) AND (e.status = 'active' OR e.end_date >= $1)
       ${only ? "AND e.id = $3" : ""}`,
    only ? [range.start, range.end, only] : [range.start, range.end]
  );
  for (const e of emps) {
    const auto = await autoScores(db, e, range);
    const { rows: ex } = await db.query("SELECT * FROM eotm_scores WHERE period_id = $1 AND employee_id = $2", [period.id, e.id]);
    const manual = ex[0]?.manual || {};
    const t = total(auto, manual, period.weights);
    const flags = [];
    const serviceDays = e.start_date ? Math.round((Date.parse(range.end) - Date.parse(e.start_date)) / 86400000) + 1 : null;
    const provisional = !!((serviceDays != null && serviceDays < minDays) || (e.end_date && e.end_date < range.end));
    if (provisional) flags.push(serviceDays != null && serviceDays < minDays ? `New starter (${serviceDays} days): provisional` : "Left during the month: provisional");
    if (t.missing.length) flags.push(`No score yet for: ${t.missing.join(", ")}`);
    const hasExtreme = Object.keys(CATS).some((k) => {
      const a = auto[k]?.score;
      return a != null && (a <= 30) && !manual[k];
    });
    if (hasExtreme) flags.push("A very low score: please check the evidence");
    const vals = [e.department || e.job_title || "Other", provisional, JSON.stringify(auto), JSON.stringify(manual), t.total, JSON.stringify(flags)];
    if (ex.length) await db.query("UPDATE eotm_scores SET role_group=$1, provisional=$2, auto=$3, manual=$4, total=$5, flags=$6, updated_at=now() WHERE id=$7", [...vals, ex[0].id]);
    else await db.query("INSERT INTO eotm_scores (role_group, provisional, auto, manual, total, flags, period_id, employee_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [...vals, period.id, e.id]);
  }
}

async function loadPeriod(db, id, lock = false) {
  const { rows } = await db.query(`SELECT * FROM eotm_periods WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`, [id]);
  if (!rows.length) throw new HttpError(404, "Not found");
  return rows[0];
}

/** Ranking with the spec's tie-break: total, then service + SOP, then teamwork. */
function rank(rows) {
  const val = (r, k) => r.manual?.[k]?.score ?? r.auto?.[k]?.score ?? -1;
  return [...rows].sort((a, b) =>
    (b.total ?? -1) - (a.total ?? -1) || val(b, "service") + val(b, "quality") - (val(a, "service") + val(a, "quality")) || val(b, "teamwork") - val(a, "teamwork")
  );
}

router.get("/eotm", requirePerm("eotm.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.*, e.full_name AS winner_name, (SELECT count(*)::int FROM eotm_scores s WHERE s.period_id = p.id) AS staff
     FROM eotm_periods p LEFT JOIN employees e ON e.id = p.winner_employee_id ORDER BY p.period DESC`
  );
  const s = await getSettings();
  res.json({ periods: rows, weights: s.eotm_weights, min_service_days: s.eotm_min_service_days, categories: CATS });
});

router.post("/eotm", requirePerm("eotm.score"), async (req, res) => {
  const period = text(req.body?.period);
  periodRange(period);
  const s = await getSettings();
  const out = await withTransaction(async (db) => {
    const { rows } = await db
      .query("INSERT INTO eotm_periods (period, weights, created_by) VALUES ($1, $2, $3) RETURNING *", [period, JSON.stringify(s.eotm_weights), req.user.username])
      .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "That month has already been started") : e));
    await rescore(db, rows[0]);
    await audit(db, req.user, "eotm.start", "eotm", rows[0].id, { period });
    return rows[0];
  });
  res.status(201).json(out);
});

router.get("/eotm/:id", requirePerm("eotm.view"), async (req, res) => {
  const p = await loadPeriod(pool, idParam(req.params.id));
  const { rows } = await pool.query(
    `SELECT s.*, e.full_name, e.preferred_name, e.job_title FROM eotm_scores s JOIN employees e ON e.id = s.employee_id WHERE s.period_id = $1`,
    [p.id]
  );
  const { rows: noms } = await pool.query(
    `SELECT n.*, a.full_name AS nominee, b.full_name AS nominator FROM eotm_nominations n JOIN employees a ON a.id = n.nominee_id
     LEFT JOIN employees b ON b.id = n.nominator_id WHERE n.period = $1 ORDER BY n.created_at`,
    [p.period]
  );
  const ranked = rank(rows);
  const top = ranked.filter((r) => !r.provisional && r.total != null);
  const tie = top.length > 1 && top[0].total === top[1].total;
  res.json({ ...p, categories: CATS, scores: ranked, nominations: noms, tie });
});

router.post("/eotm/:id/rescore", requirePerm("eotm.score"), async (req, res) => {
  await withTransaction(async (db) => {
    const p = await loadPeriod(db, idParam(req.params.id), true);
    if (p.status === "approved") throw new HttpError(400, "This month is already approved");
    await rescore(db, p);
  });
  res.json({ ok: true });
});

// Manager scores a category (or overrides the evidence-based score) with a written reason.
router.put("/eotm/:id/scores/:employeeId", requirePerm("eotm.score"), async (req, res) => {
  const b = req.body || {};
  await withTransaction(async (db) => {
    const p = await loadPeriod(db, idParam(req.params.id), true);
    if (p.status === "approved") throw new HttpError(400, "This month is already approved");
    const empId = idParam(req.params.employeeId);
    const { rows } = await db.query("SELECT * FROM eotm_scores WHERE period_id = $1 AND employee_id = $2", [p.id, empId]);
    if (!rows.length) throw new HttpError(404, "Not found");
    const e = (await db.query("SELECT user_id FROM employees WHERE id = $1", [empId])).rows[0];
    if (e?.user_id === req.user.sub) throw new HttpError(403, "You can't score yourself");
    const manual = { ...rows[0].manual };
    for (const [k, v] of Object.entries(b.manual || {})) {
      if (!CATS[k]) continue;
      if (v == null || v.score === "" || v.score == null) {
        delete manual[k];
        continue;
      }
      const score = Number(v.score);
      if (!(score >= 0 && score <= 100)) throw new HttpError(400, "Scores are from 0 to 100");
      const reason = text(v.reason);
      if (!reason) throw new HttpError(400, `Write the reason for the ${CATS[k]} score`);
      manual[k] = { score, reason, by: req.user.username };
    }
    await db.query("UPDATE eotm_scores SET manual = $1 WHERE id = $2", [JSON.stringify(manual), rows[0].id]);
    if (b.correction_answer !== undefined && rows[0].correction) {
      await db.query("UPDATE eotm_scores SET correction = correction || $1 WHERE id = $2", [JSON.stringify({ answer: text(b.correction_answer), answered_by: req.user.username }), rows[0].id]);
    }
    await rescore(db, p, { only: empId });
    await audit(db, req.user, "eotm.score", "eotm", p.id, { employee_id: empId, manual });
  });
  res.json({ ok: true });
});

router.post("/eotm/:id/approve", requirePerm("eotm.approve"), async (req, res) => {
  const b = req.body || {};
  const out = await withTransaction(async (db) => {
    const p = await loadPeriod(db, idParam(req.params.id), true);
    if (p.status === "approved") throw new HttpError(400, "Already approved");
    const winner = Number(b.winner_employee_id);
    const { rows } = await db.query("SELECT s.*, e.full_name, e.preferred_name FROM eotm_scores s JOIN employees e ON e.id = s.employee_id WHERE s.period_id = $1", [p.id]);
    const w = rows.find((r) => r.employee_id === winner);
    if (!w) throw new HttpError(400, "Choose the winner");
    const ranked = rank(rows.filter((r) => !r.provisional && r.total != null));
    const tieNote = textOrNull(b.tie_break_note);
    if (ranked[0] && ranked[0].employee_id !== winner && !tieNote) throw new HttpError(400, `${ranked[0].full_name} has the top score. Write why the panel chose someone else.`);
    if (ranked.length > 1 && ranked[0].total === ranked[1].total && !tieNote) throw new HttpError(400, "There is a tie. Write the panel's tie-break decision.");
    const name = w.preferred_name || w.full_name;
    const month = new Date(p.period + "-01T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
    const announcement = textOrNull(b.announcement) || `Congratulations to ${name}, our Employee of the Month for ${month}! Thank you for your hard work and great service.`;
    const { rows: upd } = await db.query(
      "UPDATE eotm_periods SET status = 'approved', winner_employee_id = $2, tie_break_note = $3, award = $4, announcement = $5, approved_by = $6, approved_at = now() WHERE id = $1 RETURNING *",
      [p.id, winner, tieNote, textOrNull(b.award), announcement, req.user.username]
    );
    await audit(db, req.user, "eotm.approve", "eotm", p.id, { winner, tie_break_note: tieNote, award: b.award });
    return upd[0];
  });
  res.json(out);
});

// ---------- staff side ----------

async function myEmp(req) {
  const { rows } = await pool.query("SELECT * FROM employees WHERE user_id = $1", [req.user.sub]);
  if (!rows.length) throw new HttpError(403, "Your login isn't linked to a staff record");
  return rows[0];
}

router.get("/me/eotm", requirePerm("me.more"), async (req, res) => {
  const { rows: me } = await pool.query("SELECT * FROM employees WHERE user_id = $1", [req.user.sub]);
  const { rows: winners } = await pool.query(
    `SELECT p.period, p.announcement, coalesce(e.preferred_name, e.full_name) AS winner FROM eotm_periods p JOIN employees e ON e.id = p.winner_employee_id
     WHERE p.status = 'approved' ORDER BY p.period DESC LIMIT 12`
  );
  if (!me.length) return res.json({ winners, scores: [], colleagues: [] });
  const { rows: scores } = await pool.query(
    `SELECT s.id, p.period, p.status, s.auto, s.manual, s.total, s.provisional, s.correction FROM eotm_scores s JOIN eotm_periods p ON p.id = s.period_id
     WHERE s.employee_id = $1 ORDER BY p.period DESC LIMIT 6`,
    [me[0].id]
  );
  // Staff see their own breakdown; managers' reasons are shown but not who else scored what.
  for (const s of scores) for (const v of Object.values(s.manual || {})) delete v.by;
  const { rows: colleagues } = await pool.query("SELECT id, coalesce(preferred_name, full_name) AS name FROM employees WHERE status = 'active' AND id <> $1 ORDER BY 2", [me[0].id]);
  const month = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);
  const { rows: mine } = await pool.query("SELECT n.*, e.full_name AS nominee FROM eotm_nominations n JOIN employees e ON e.id = n.nominee_id WHERE n.nominator_id = $1 AND n.period = $2", [me[0].id, month]);
  res.json({ winners, scores, colleagues, categories: CATS, month, my_nomination: mine[0] || null });
});

router.post("/me/eotm/nominate", requirePerm("me.more"), async (req, res) => {
  const me = await myEmp(req);
  const nominee = Number(req.body?.nominee_id);
  const reason = text(req.body?.reason);
  if (!nominee || nominee === me.id) throw new HttpError(400, "Choose a colleague (not yourself)");
  if (reason.length < 10) throw new HttpError(400, "Say what they did, in a sentence or two");
  const month = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);
  const { rows } = await pool
    .query("INSERT INTO eotm_nominations (period, nominee_id, nominator_id, reason, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *", [month, nominee, me.id, reason, req.user.username])
    .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "You've already nominated someone this month") : e));
  res.status(201).json(rows[0]);
});

router.post("/me/eotm/:scoreId/correction", requirePerm("me.more"), async (req, res) => {
  const me = await myEmp(req);
  const t = text(req.body?.text);
  if (!t) throw new HttpError(400, "Say what is wrong");
  const { rowCount } = await pool.query(
    `UPDATE eotm_scores s SET correction = $3 FROM eotm_periods p WHERE s.id = $1 AND s.employee_id = $2 AND p.id = s.period_id AND p.status = 'review'`,
    [idParam(req.params.scoreId), me.id, JSON.stringify({ text: t, at: new Date().toISOString() })]
  );
  if (!rowCount) throw new HttpError(400, "This month is already closed");
  await audit(null, req.user, "eotm.correction_request", "eotm_score", req.params.scoreId, { text: t });
  res.json({ ok: true });
});

function addReports(REPORTS) {
  REPORTS.eotm_history = {
    title: "Employee of the Month: winners and leaderboard",
    perm: "eotm.view",
    dated: true,
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT coalesce(e.preferred_name, e.full_name) AS name, e.department, count(s.id)::int AS months, round(avg(s.total), 1)::float AS avg_score,
                count(p.id) FILTER (WHERE p.winner_employee_id = e.id)::int AS wins,
                string_agg(CASE WHEN p.winner_employee_id = e.id THEN p.period END, ', ' ORDER BY p.period) AS won_in
         FROM eotm_scores s JOIN eotm_periods p ON p.id = s.period_id JOIN employees e ON e.id = s.employee_id
         WHERE p.period BETWEEN to_char($1::date, 'YYYY-MM') AND to_char($2::date, 'YYYY-MM') AND s.total IS NOT NULL
         GROUP BY e.id ORDER BY wins DESC, avg_score DESC`,
        [from, to]
      );
      return {
        columns: [["name", "Staff"], ["department", "Group"], ["months", "Months scored", "num"], ["avg_score", "Average score", "num"], ["wins", "Wins", "num"], ["won_in", "Won in"]],
        rows,
      };
    },
  };
}

module.exports = router;
module.exports.addReports = addReports;
module.exports.CATS = CATS;
