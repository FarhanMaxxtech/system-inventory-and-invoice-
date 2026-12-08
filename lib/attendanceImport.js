// Reads an attendance file exported from a fingerprint / face / card time clock (or typed up in Excel)
// and turns it into one record per staff member per day: first clock in, last clock out, break.
//
// Two layouts are understood, whatever the column names' exact wording:
//  - one row per punch:  ID / Name, Date + Time (or one "Date/Time" column)
//  - one row per day:    ID / Name, Date, In, Out (several In/Out pairs are fine)
// Dates are read day-first (31/12/2026), unless the file is clearly month-first.

const norm = (h) => String(h ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const words = (h) => norm(h).split(" ");

function classify(header) {
  const h = norm(header);
  const w = words(header);
  if (!h) return null;
  const has = (...xs) => xs.some((x) => w.includes(x));
  if (/\b(dept|department|jabatan|branch|outlet|location|device|machine|terminal|verify|verification|state|status|type|remark|note|exception|ot|overtime|late|early|work|total|hours?|duration)\b/.test(h)
      && !/\b(in|out)\b/.test(h)) return null;
  if (has("out", "keluar") || /off duty|clock ?out|check ?out|time ?out/.test(h)) return "out";
  if (has("in", "masuk") || /on duty|clock ?in|check ?in|time ?in/.test(h)) return "in";
  if (has("name", "nama")) return "name";
  if ((has("date", "tarikh") || h === "day") && has("time", "masa")) return "datetime";
  if (has("datetime", "timestamp", "punch", "checktime") || /date time/.test(h)) return "datetime";
  if (has("date", "tarikh") || h === "day") return "date";
  if (has("time", "masa", "clock")) return "time";
  if (has("id", "no", "number", "code", "pin", "badge", "card", "enroll", "enrollment", "acno", "userid", "empno", "staffid") || /^ac no$/.test(h)) return "id";
  return null;
}

/** Find the header row (within the first 20 rows) and what each column holds. */
function findColumns(rows) {
  for (let r = 0; r < Math.min(rows.length, 20); r++) {
    const cols = { id: -1, name: -1, date: -1, datetime: -1, time: -1, in: [], out: [] };
    const ids = [];
    (rows[r] || []).forEach((cell, i) => {
      const k = classify(cell);
      if (k === "in" || k === "out") cols[k].push(i);
      else if (k === "id") ids.push(i);
      else if (k && cols[k] === -1) cols[k] = i;
    });
    // A bare "No." is often just the row number: prefer a column like "AC-No." or "Emp ID".
    const bare = (i) => ["no", "number", "sn", "s n", "bil"].includes(norm(rows[r][i]));
    cols.id = ids.find((i) => !bare(i)) ?? ids[0] ?? -1;
    // A lone "Time" column holds the full date and time of each punch.
    if (cols.datetime < 0 && cols.date < 0 && cols.time >= 0) [cols.datetime, cols.time] = [cols.time, -1];
    const who = cols.id >= 0 || cols.name >= 0;
    const when = cols.datetime >= 0 || (cols.date >= 0 && (cols.time >= 0 || cols.in.length || cols.out.length));
    if (who && when) return { headerRow: r, ...cols, layout: cols.in.length || cols.out.length ? "daily" : "punch" };
  }
  return null;
}

const pad = (n) => String(n).padStart(2, "0");

/** "HH:MM" from a time string or an Excel day fraction, else null. */
function parseTime(v) {
  const s = String(v ?? "").trim();
  if (!s || s === "-" || /^0+$/.test(s)) return null;
  if (/^0?\.\d+$|^0$/.test(s)) {
    const mins = Math.round(Number(s) * 24 * 60);
    return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
  }
  const m = s.match(/(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([ap])?\.?\s*m?\.?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (m[4]) {
    const pm = m[4].toLowerCase() === "p";
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  }
  if (h > 23 || min > 59) return null;
  return `${pad(h)}:${pad(min)}`;
}

/** Split a cell into date parts { a, b, c, iso } and a time, without deciding day/month order yet. */
function splitDate(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    // Excel serial date (days since 1899-12-30), possibly with a time fraction.
    const n = Number(s);
    const d = new Date(Math.round((n - 25569) * 86400000));
    const frac = n - Math.floor(n);
    return { iso: d.toISOString().slice(0, 10), time: frac ? parseTime(String(frac)) : null };
  }
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(.*))?$/);
  if (m) return { iso: `${m[1]}-${pad(m[2])}-${pad(m[3])}`, time: m[4] ? parseTime(m[4]) : null };
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[ T,]+(.*))?$/);
  if (m) return { a: Number(m[1]), b: Number(m[2]), y: m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), time: m[4] ? parseTime(m[4]) : null };
  const t = Date.parse(s);
  if (!Number.isNaN(t) && /[a-z]/i.test(s)) {
    const d = new Date(t);
    return { iso: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: /\d:\d/.test(s) ? parseTime(s.match(/\d{1,2}:\d{2}(:\d{2})?\s*([ap]m)?/i)?.[0]) : null };
  }
  return null;
}

function toIso(p, monthFirst) {
  if (!p) return null;
  if (p.iso) return valid(p.iso) ? p.iso : null;
  const [d, mo] = monthFirst ? [p.b, p.a] : [p.a, p.b];
  const iso = `${p.y}-${pad(mo)}-${pad(d)}`;
  return valid(iso) ? iso : null;
}
const valid = (iso) => {
  const d = new Date(iso + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso && iso >= "2000-01-01" && iso <= "2100-01-01";
};
const minsOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/**
 * rows: the sheet as an array of rows (arrays of cell text).
 * Returns { layout, columns, records: [{ key, id_text, name, day, in_time, out_time, break_mins, punches }], skipped, error }.
 * break_mins is null when the file doesn't show breaks.
 */
function parseAttendance(rows) {
  rows = (Array.isArray(rows) ? rows : []).map((r) => (Array.isArray(r) ? r.map((c) => (c == null ? "" : String(c).trim())) : []));
  const cols = findColumns(rows);
  if (!cols) {
    return { error: "Couldn't find the columns in this file. It needs a staff ID or name column, and the date and time of each clock in (or Date, In and Out columns)." };
  }
  const data = rows.slice(cols.headerRow + 1).filter((r) => r.some((c) => c !== ""));
  // "Punch time" next to a "Date" column may hold only the time.
  if (cols.datetime >= 0 && cols.date >= 0) {
    const sample = data.slice(0, 50).filter((r) => r[cols.datetime]);
    if (sample.filter((r) => splitDate(r[cols.datetime])).length < sample.length / 2) [cols.time, cols.datetime] = [cols.datetime, -1];
  }
  const dateCol = cols.datetime >= 0 ? cols.datetime : cols.date;
  // Day-first unless some date only makes sense month-first.
  const parts = data.map((r) => splitDate(r[dateCol]));
  const monthFirst = parts.some((p) => p && !p.iso && p.b > 12) && !parts.some((p) => p && !p.iso && p.a > 12);

  const byDay = new Map();
  let skipped = 0;
  data.forEach((r, i) => {
    const idText = cols.id >= 0 ? r[cols.id] : "";
    const name = cols.name >= 0 ? r[cols.name] : "";
    const day = toIso(parts[i], monthFirst);
    if ((!idText && !name) || !day) return void skipped++;
    const key = (idText || name).toLowerCase().replace(/\s+/g, " ");
    const k = `${key}|${day}`;
    if (!byDay.has(k)) byDay.set(k, { key, id_text: idText, name, day, punches: [], ins: [], outs: [] });
    const rec = byDay.get(k);
    if (!rec.name && name) rec.name = name;
    if (cols.layout === "punch") {
      const t = cols.time >= 0 && cols.time !== dateCol ? parseTime(r[cols.time]) || parts[i].time : parts[i].time;
      if (t) rec.punches.push(t);
      else skipped++;
    } else {
      cols.in.forEach((c) => { const t = parseTime(r[c]) || splitDate(r[c])?.time; if (t) rec.ins.push({ c, t }); });
      cols.out.forEach((c) => { const t = parseTime(r[c]) || splitDate(r[c])?.time; if (t) rec.outs.push({ c, t }); });
    }
  });

  const records = [];
  for (const rec of byDay.values()) {
    let inT = null, outT = null, brk = null, count = 0;
    if (cols.layout === "punch") {
      // Sort and drop repeat scans within 2 minutes of the one before.
      const p = [...new Set(rec.punches)].sort().filter((t, i, a) => i === 0 || minsOf(t) - minsOf(a[i - 1]) > 2);
      count = p.length;
      if (!p.length) continue;
      inT = p[0];
      outT = p.length > 1 ? p[p.length - 1] : null;
      // in, out for break, back in, out: the gaps between pairs are breaks.
      if (p.length >= 4 && p.length % 2 === 0) {
        brk = 0;
        for (let j = 1; j + 1 < p.length; j += 2) brk += minsOf(p[j + 1]) - minsOf(p[j]);
      }
    } else {
      const ins = rec.ins.map((x) => x.t).sort();
      const outs = rec.outs.map((x) => x.t).sort();
      count = ins.length + outs.length;
      if (!count) continue;
      inT = ins[0] || null;
      outT = outs.length ? outs[outs.length - 1] : null;
      if (!inT) continue;
      // In1/Out1/In2/Out2 pairs: time between Out1 and In2 is the break.
      if (ins.length >= 2 && outs.length >= 2) {
        brk = 0;
        for (let j = 0; j + 1 < Math.min(ins.length, outs.length); j++) brk += Math.max(0, minsOf(ins[j + 1]) - minsOf(outs[j]));
      }
    }
    records.push({ key: rec.key, id_text: rec.id_text, name: rec.name, day: rec.day, in_time: inT, out_time: outT, break_mins: brk, punches: count });
  }
  records.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.key < b.key ? -1 : 1));
  const header = rows[cols.headerRow];
  const nameOf = (i) => (i >= 0 ? header[i] : null);
  return {
    layout: cols.layout,
    columns: {
      id: nameOf(cols.id), name: nameOf(cols.name), date: nameOf(dateCol), time: cols.layout === "punch" ? nameOf(cols.time) : null,
      in: cols.in.map(nameOf), out: cols.out.map(nameOf),
    },
    month_first: monthFirst,
    records,
    skipped,
  };
}

const simple = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const digits = (s) => (/^\d+$/.test(String(s ?? "").trim()) ? String(Number(String(s).trim())) : null);

/** Match file keys to staff: remembered matches first, then staff number, then name. */
function matchEmployees(records, employees, remembered = {}) {
  const out = {};
  for (const r of records) {
    if (r.key in out) continue;
    const saved = Number(remembered[r.key]);
    let e = saved && employees.find((x) => x.id === saved);
    if (!e && r.id_text) {
      const t = simple(r.id_text), n = digits(r.id_text);
      e = employees.find((x) => simple(x.emp_no) === t) || (n && employees.find((x) => digits(x.emp_no) === n));
    }
    if (!e && r.name) {
      const t = simple(r.name);
      e = employees.find((x) => simple(x.full_name) === t || (x.preferred_name && simple(x.preferred_name) === t));
    }
    out[r.key] = e ? e.id : null;
  }
  return out;
}

module.exports = { parseAttendance, matchEmployees, parseTime };
