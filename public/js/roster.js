"use strict";
// Weekly roster and the shared clock-in tablet.

const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const addDays = (d, n) => {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const mondayOf = (d) => {
  const t = new Date(d + "T00:00:00Z");
  return addDays(d, -((t.getUTCDay() + 6) % 7));
};
// A normal shift is 9 hours from start to end, break included (Goda, 2026-12-18).
// Anything longer is overtime.
const NORMAL_SHIFT_HOURS = 9;
const shiftLength = (s) => {
  const m = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  let mins = m(s.end_time) - m(s.start_time);
  if (mins <= 0) mins += 24 * 60;
  return mins / 60;
};
const shiftOt = (s) => Math.max(0, shiftLength(s) - NORMAL_SHIFT_HOURS);
const markHours = (marks) => marks.reduce((a, m) => a + (DAY_MARKS[m.kind]?.hours || 0), 0);
// Day marks instead of a shift (Goda, 2026-12-18): MC and UPL red, AL green, OFF-DAY bold black.
// OFFICE (office work day) shows solid black and counts as a normal 9-hour day, no OT.
const DAY_MARKS = {
  OFFICE: { label: "OFFICE", cls: "mark-office", fg: "#ffffff", bg: "#18181b", hours: NORMAL_SHIFT_HOURS },
  OFF: { label: "OFF-DAY", cls: "mark-off", fg: "#18181b", bg: "#f4f4f5" },
  AL: { label: "AL", cls: "mark-al", fg: "#15803d", bg: "#dcfce7" },
  MC: { label: "MC", cls: "mark-red", fg: "#b91c1c", bg: "#fee2e2" },
  UPL: { label: "UPL", cls: "mark-red", fg: "#b91c1c", bg: "#fee2e2" },
};

// ---------- roster sheet: one clean picture of the week, used for Print and Save as PDF ----------

const loadImg = (src) =>
  new Promise((ok) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = () => ok(null);
    i.src = src;
  });

// Draws the whole week on a canvas: logo, company name, week, every day, totals and OT.
// scale = pixels per layout unit: 4 gives a 6400px-wide sheet, sharp on A4 at print resolution.
async function drawRosterSheet({ start, days, employees, shifts, leave, hol, marks = [] }, SCALE = 4) {
  const W = 1600, PAD = 48;
  const staffW = 230, hoursW = 140, dayW = (W - PAD * 2 - staffW - hoursW) / 7;
  const font = (w, px) => `${w} ${px}px Inter, "Segoe UI", system-ui, -apple-system, Arial, sans-serif`;
  const C = { text: "#18181b", muted: "#6b7280", line: "#e5e7eb", head: "#f4f4f5", brand: "#29683a", chip: "#ecfdf3", ot: "#a16207", leave: "#fef9e7", ph: "#fef9e7" };
  const chipH = 66, leaveH = 30, gap = 6, cellPad = 8, headH = 54;

  const rows = employees.map((e) => {
    const cells = days.map((d) => ({
      shifts: shifts.filter((s) => s.employee_id === e.id && s.day === d.date),
      leave: leave.filter((l) => l.employee_id === e.id && l.start_date <= d.date && l.end_date >= d.date),
      mark: marks.find((m) => m.employee_id === e.id && m.day === d.date),
    }));
    const mine = shifts.filter((s) => s.employee_id === e.id);
    const tall = Math.max(1, ...cells.map((c) => c.shifts.length * (chipH + gap) + (c.leave.length + (c.mark ? 1 : 0)) * (leaveH + gap)));
    return { e, cells, h: Math.max(64, tall + cellPad * 2 - gap), total: mine.reduce((a, s) => a + shiftLength(s), 0) + markHours(marks.filter((m) => m.employee_id === e.id)), ot: mine.reduce((a, s) => a + shiftOt(s), 0) };
  });

  const topH = 150, footH = 70;
  const tableH = headH + (rows.length ? rows.reduce((a, r) => a + r.h, 0) : 70);
  const H = PAD + topH + tableH + footH;
  const cv = document.createElement("canvas");
  cv.width = W * SCALE;
  cv.height = H * SCALE;
  const g = cv.getContext("2d");
  g.scale(SCALE, SCALE);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, W, H);
  g.textBaseline = "alphabetic";
  const text = (t, x, y, f, color = C.text, align = "left") => {
    g.font = f;
    g.fillStyle = color;
    g.textAlign = align;
    g.fillText(t, x, y);
  };
  const fit = (t, f, max) => {
    g.font = f;
    if (g.measureText(t).width <= max) return t;
    while (t.length > 1 && g.measureText(t + "…").width > max) t = t.slice(0, -1);
    return t + "…";
  };
  const round = (x, y, w, h, r, fill) => {
    g.beginPath();
    g.roundRect(x, y, w, h, r);
    g.fillStyle = fill;
    g.fill();
  };

  // Header: logo, company, title, week
  const logo = await loadImg("/logo.png");
  let x = PAD;
  if (logo) {
    const lh = 104, lw = (logo.width / logo.height) * lh;
    g.drawImage(logo, PAD, PAD, lw, lh);
    x = PAD + lw + 28;
  }
  const company = state.settings?.company_name || "Cheevit Cheeva";
  const legal = state.settings?.legal_name ?? "Forsee Joy Sdn Bhd";
  text(company, x, PAD + 34, font(700, 30));
  if (legal) text(legal, x, PAD + 62, font(500, 18), C.muted);
  text("Weekly roster", W - PAD, PAD + 34, font(700, 30), C.brand, "right");
  const end = days[6].date;
  text(`${fmtDate(start)} – ${fmtDate(end)}`, W - PAD, PAD + 62, font(500, 18), C.muted, "right");
  g.fillStyle = C.brand;
  g.fillRect(PAD, PAD + topH - 24, W - PAD * 2, 3);

  // Table
  const tx = PAD, ty = PAD + topH;
  const colX = (i) => tx + staffW + i * dayW;
  round(tx, ty, W - PAD * 2, headH, 0, C.head);
  days.forEach((d, i) => {
    if (hol[d.date]) {
      g.fillStyle = C.ph;
      g.fillRect(colX(i), ty, dayW, tableH);
    }
  });
  text("STAFF", tx + 14, ty + 33, font(700, 14), C.muted);
  days.forEach((d, i) => {
    const label = `${d.dow.toUpperCase()} ${new Date(d.date + "T00:00:00").getDate()}`;
    text(label, colX(i) + dayW / 2, ty + (hol[d.date] ? 26 : 33), font(700, 15), C.text, "center");
    if (hol[d.date]) text(fit(hol[d.date], font(500, 12), dayW - 12), colX(i) + dayW / 2, ty + 44, font(500, 12), C.ot, "center");
  });
  text("HOURS", W - PAD - 14, ty + 33, font(700, 14), C.muted, "right");

  let y = ty + headH;
  if (!rows.length) text("No staff yet.", tx + 14, y + 42, font(500, 16), C.muted);
  rows.forEach((r, ri) => {
    if (ri % 2 === 1) {
      g.fillStyle = "rgba(0,0,0,.018)";
      g.fillRect(tx, y, W - PAD * 2, r.h);
    }
    text(fit(r.e.preferred_name || r.e.full_name, font(700, 18), staffW - 24), tx + 14, y + 32, font(700, 18));
    const sub = r.e.job_title || r.e.department || "";
    if (sub) text(fit(sub, font(400, 14), staffW - 24), tx + 14, y + 54, font(400, 14), C.muted);
    r.cells.forEach((c, i) => {
      let cy = y + cellPad;
      const cx = colX(i) + cellPad, cw = dayW - cellPad * 2;
      c.leave.forEach((l) => {
        round(cx, cy, cw, leaveH, 7, C.leave);
        text(fit(`${l.type}${l.status === "pending" ? " (asked)" : ""}`, font(600, 13), cw - 16), cx + 9, cy + 20, font(600, 13), C.ot);
        cy += leaveH + gap;
      });
      if (c.mark) {
        const m = DAY_MARKS[c.mark.kind] || { label: c.mark.kind, fg: C.text, bg: C.head };
        round(cx, cy, cw, leaveH + 6, 7, m.bg);
        text(m.label, cx + cw / 2, cy + 24, font(800, 16), m.fg, "center");
        cy += leaveH + 6 + gap;
      }
      c.shifts.forEach((s) => {
        round(cx, cy, cw, chipH, 8, C.chip);
        text(`${s.start_time}–${s.end_time}`, cx + 9, cy + 23, font(700, 16));
        const len = `${fmtNum(shiftLength(s))}h`;
        text(len, cx + 9, cy + 42, font(500, 13), C.muted);
        if (shiftOt(s) > 0) {
          g.font = font(500, 13);
          const lw = g.measureText(len + " · ").width;
          text("·", cx + 9 + g.measureText(len + " ").width, cy + 42, font(500, 13), C.muted);
          text(`${fmtNum(shiftOt(s))}h OT`, cx + 9 + lw, cy + 42, font(700, 13), C.ot);
        }
        if (s.role) text(fit(s.role, font(500, 13), cw - 18), cx + 9, cy + 59, font(500, 13), C.text);
        cy += chipH + gap;
      });
    });
    text(`${fmtNum(r.total)}h`, W - PAD - 14, y + 32, font(700, 18), C.text, "right");
    text(r.ot > 0 ? `${fmtNum(r.ot)}h OT` : "no OT", W - PAD - 14, y + 54, font(r.ot > 0 ? 700 : 400, 14), r.ot > 0 ? C.ot : C.muted, "right");
    y += r.h;
    g.fillStyle = C.line;
    g.fillRect(tx, y - 1, W - PAD * 2, 1);
  });
  // grid lines
  g.strokeStyle = C.line;
  g.lineWidth = 1;
  g.strokeRect(tx + 0.5, ty + 0.5, W - PAD * 2 - 1, tableH - 1);
  for (let i = 0; i <= 7; i++) {
    g.fillStyle = C.line;
    g.fillRect(colX(i), ty, 1, tableH);
  }
  g.fillRect(tx, ty + headH - 1, W - PAD * 2, 1);

  // Footer
  const fy = ty + tableH + 40;
  text(`Normal shift: ${NORMAL_SHIFT_HOURS} hours including break. Time beyond that is overtime (OT). OFFICE counts as ${NORMAL_SHIFT_HOURS} hours.`, PAD, fy, font(400, 14), C.muted);
  text(`Printed ${fmtDate(today())}`, W - PAD, fy, font(400, 14), C.muted, "right");
  return cv;
}

async function printRosterSheet(cv, title) {
  let box = $("#print-sheet");
  if (!box) {
    box = document.createElement("div");
    box.id = "print-sheet";
    document.body.appendChild(box);
  }
  box.innerHTML = `<img alt="${esc(title)}" src="${cv.toDataURL("image/png")}" />`;
  await new Promise((ok) => ($("img", box).complete ? ok() : ($("img", box).onload = ok)));
  document.body.classList.add("printing-sheet");
  const page = document.createElement("style");
  page.textContent = "@page { size: A4 landscape; margin: 10mm; }";
  document.head.appendChild(page);
  const done = () => {
    document.body.classList.remove("printing-sheet");
    page.remove();
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
}

// One landscape A4 page with the sheet fitted inside 8 mm margins.
async function saveRosterPdf(cv, filename) {
  if (!window.jspdf) await loadScript("/vendor/jspdf/jspdf.umd.min.js");
  const doc = new window.jspdf.jsPDF({ orientation: "landscape", unit: "mm", format: "a4", compress: true });
  const pw = doc.internal.pageSize.getWidth(), ph = doc.internal.pageSize.getHeight(), m = 8;
  const k = Math.min((pw - m * 2) / cv.width, (ph - m * 2) / cv.height);
  const w = cv.width * k, h = cv.height * k;
  doc.addImage(cv, "PNG", (pw - w) / 2, m, w, h, undefined, "FAST");
  doc.setProperties({ title: filename.replace(/\.pdf$/, "") });
  doc.save(filename);
}

registerView("roster", {
  title: "Roster",
  icon: "📅",
  nav: true,
  order: 6.3,
  perm: ["roster.edit", "hr.view"],
  async load(main, [week]) {
    const start = mondayOf(/^\d{4}-\d{2}-\d{2}$/.test(week || "") ? week : today());
    const end = addDays(start, 6);
    const data = await api(`/shifts?from=${start}&to=${end}`);
    const edit = can("roster.edit");
    const days = DOW.map((d, i) => ({ dow: d, date: addDays(start, i) }));
    const hol = Object.fromEntries(data.holidays.map((h) => [h.day, h.name]));
    const marks = data.marks || [];
    const markOf = (empId, day) => marks.find((m) => m.employee_id === empId && m.day === day);
    const cell = (emp, day) => {
      const shifts = data.shifts.filter((s) => s.employee_id === emp.id && s.day === day);
      const leave = data.leave.filter((l) => l.employee_id === emp.id && l.start_date <= day && l.end_date >= day);
      const mark = markOf(emp.id, day);
      return `<td class="${edit ? "cell" : ""}" data-emp="${emp.id}" data-day="${day}">
        ${mark ? `<span class="mark-chip ${DAY_MARKS[mark.kind]?.cls || ""}">${esc(DAY_MARKS[mark.kind]?.label || mark.kind)}</span>` : ""}
        ${leave.map((l) => `<span class="leave-chip">${esc(l.type)}${l.status === "pending" ? " (asked)" : ""}</span>`).join("")}
        ${shifts.map((s) => `<span class="shift-chip" data-shift="${s.id}">${s.start_time}–${s.end_time}<br><small>${fmtNum(shiftLength(s))}h${shiftOt(s) > 0 ? ` · <span class="ot">${fmtNum(shiftOt(s))}h OT</span>` : ""}</small>${s.role ? `<br><small>${esc(s.role)}</small>` : ""}</span>`).join("")}</td>`;
    };
    const hoursCell = (shifts, empMarks) => {
      const total = shifts.reduce((a, s) => a + shiftLength(s), 0) + markHours(empMarks);
      const ot = shifts.reduce((a, s) => a + shiftOt(s), 0);
      return `<td class="num hours"><strong>${fmtNum(total)}h</strong>${ot > 0 ? `<div class="ot">${fmtNum(ot)}h OT</div>` : `<div class="sub">no OT</div>`}</td>`;
    };
    main.innerHTML = `<div class="page-head"><h1>Roster</h1><span class="spacer"></span>
        <a class="btn ghost" href="#/roster/${addDays(start, -7)}">← Previous week</a>
        <a class="btn ghost" href="#/roster/${mondayOf(today())}">This week</a>
        <a class="btn ghost" href="#/roster/${addDays(start, 7)}">Next week →</a>
        ${edit ? `<button class="btn" id="copy-week">Copy last week into this week</button>` : ""}
        <button class="btn ghost" id="roster-print">Print</button>
        <button class="btn ghost" id="roster-save">Save as PDF</button></div>
      <p class="muted">Week of ${fmtDate(start)}. A normal shift is ${NORMAL_SHIFT_HOURS} hours including break; time beyond that shows as OT.${edit ? " Click a box to add a shift or mark OFFICE, OFF-DAY, AL, MC or UPL (OFFICE counts as ${NORMAL_SHIFT_HOURS}h); click a shift to change it." : ""}</p>
      <div class="table-wrap"><table class="roster"><thead><tr><th>Staff</th>
        ${days.map((d) => `<th class="${hol[d.date] ? "ph" : ""}">${d.dow} ${fmtDate(d.date).replace(/,? \d{4}$/, "")}${hol[d.date] ? `<br><small>${esc(hol[d.date])}</small>` : ""}</th>`).join("")}
        <th class="num">Hours</th></tr></thead>
      <tbody>${data.employees.length ? data.employees.map((e) => `<tr><td class="emp"><strong>${esc(e.preferred_name || e.full_name)}</strong><div class="sub">${esc(e.job_title || e.department || "")}</div></td>
        ${days.map((d) => cell(e, d.date)).join("")}
        ${hoursCell(data.shifts.filter((s) => s.employee_id === e.id), marks.filter((m) => m.employee_id === e.id))}</tr>`).join("")
        : `<tr><td colspan="9" class="empty">Add staff on the Staff page first.</td></tr>`}</tbody></table></div>`;
    const sheet = () => drawRosterSheet({ start, days, employees: data.employees, shifts: data.shifts, leave: data.leave, hol, marks });
    $("#roster-print").addEventListener("click", async () => printRosterSheet(await sheet(), `Roster ${start}`));
    $("#roster-save").addEventListener("click", async (ev) => {
      const done = markBusy(ev.currentTarget);
      try {
        await saveRosterPdf(await sheet(), `roster-${start}.pdf`);
      } catch (ex) {
        toast(ex.message || "Could not make the PDF");
      } finally {
        done();
      }
    });
    if (!edit) return;
    const empName = (id) => {
      const e = data.employees.find((x) => x.id === id);
      return e ? e.preferred_name || e.full_name : "";
    };
    const shiftDialog = (s, empId, day) => {
      const who = s ? s.employee_id : empId;
      const when = s ? s.day : day;
      const mark = markOf(who, when);
      const current = mark && !s ? mark.kind : "SHIFT";
      openDialog({
        title: `${empName(who)}, ${fmtDate(when)}`,
        body: `<div class="day-type">${[["SHIFT", "Shift"], ...Object.entries(DAY_MARKS).map(([k, m]) => [k, m.label])].map(([k, label]) =>
            `<label class="${k === "SHIFT" ? "" : DAY_MARKS[k].cls}"><input type="radio" name="day_type" value="${k}" ${k === current ? "checked" : ""} /><span>${label}</span></label>`).join("")}</div>
          <div class="shift-fields"><div class="row"><label>Start <input type="time" name="start_time" required value="${s?.start_time || "09:00"}" /></label>
            <label>End <input type="time" name="end_time" required value="${s?.end_time || "18:00"}" /></label>
            <label>Break (minutes) <input type="number" name="break_mins" min="0" value="${s?.break_mins ?? 60}" /></label></div>
          <div class="extra-hours"><span class="muted">Add extra hours:</span>
            ${[30, 60, 120, 180].map((m) => `<button type="button" class="btn ghost" data-add="${m}">+${m < 60 ? `${m} min` : `${m / 60}h`}</button>`).join("")}
            <strong id="shift-len"></strong></div>
          <div class="row"><label>Role / station <input name="role" value="${esc(s?.role || "")}" placeholder="e.g. Bar, Kitchen, Cashier" /></label>
            <label>Note <input name="note" value="${esc(s?.note || "")}" /></label></div></div>
          <p class="muted mark-hint">Saving a mark replaces any shift on this day.</p>`,
        actions: s ? [{ label: "Delete shift", cls: "danger", onClick: async () => {
          await api(`/shifts/${s.id}`, { method: "DELETE" });
          route();
        } }] : mark ? [{ label: "Clear day", cls: "danger", onClick: async () => {
          await api(`/roster-marks?employee_id=${who}&day=${when}`, { method: "DELETE" });
          route();
        } }] : [],
        onSubmit: async (f) => {
          const kind = f.day_type.value;
          if (kind !== "SHIFT") {
            await api("/roster-marks", { method: "PUT", body: { employee_id: who, day: when, kind } });
            return route();
          }
          const body = { employee_id: who, day: when, start_time: f.start_time.value, end_time: f.end_time.value, break_mins: f.break_mins.value, role: f.role.value, note: f.note.value };
          await api(s ? `/shifts/${s.id}` : "/shifts", { method: s ? "PUT" : "POST", body });
          route();
        },
      });
      wireExtraHours();
      const f = $("#shift-len").closest("form");
      const sync = () => {
        const isShift = f.day_type.value === "SHIFT";
        $(".shift-fields", f).hidden = !isShift;
        $(".mark-hint", f).hidden = isShift;
        f.start_time.required = f.end_time.required = isShift;
      };
      f.querySelectorAll("[name=day_type]").forEach((r) => r.addEventListener("change", sync));
      sync();
    };
    // A manager can stretch a shift at the last minute: the buttons push the end time later,
    // and the line beside them shows the new length and any OT.
    const wireExtraHours = () => {
      const f = $("#shift-len")?.closest("form");
      if (!f) return;
      const show = () => {
        const s = { start_time: f.start_time.value, end_time: f.end_time.value };
        if (!s.start_time || !s.end_time) return;
        const ot = shiftOt(s);
        $("#shift-len").innerHTML = `= ${fmtNum(shiftLength(s))}h${ot > 0 ? ` · <span class="ot">${fmtNum(ot)}h OT</span>` : ""}`;
      };
      f.querySelectorAll("[data-add]").forEach((b) =>
        b.addEventListener("click", () => {
          const [h, m] = f.end_time.value.split(":").map(Number);
          const t = (h * 60 + m + Number(b.dataset.add)) % (24 * 60);
          f.end_time.value = `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
          show();
        })
      );
      f.start_time.addEventListener("input", show);
      f.end_time.addEventListener("input", show);
      show();
    };
    $$(".roster td.cell").forEach((td) =>
      td.addEventListener("click", (ev) => {
        const chip = ev.target.closest("[data-shift]");
        if (chip) return shiftDialog(data.shifts.find((s) => s.id === Number(chip.dataset.shift)));
        shiftDialog(null, Number(td.dataset.emp), td.dataset.day);
      })
    );
    $("#copy-week").addEventListener("click", async () => {
      const r = await api("/shifts/copy-week", { method: "POST", body: { from: addDays(start, -7), to: start } });
      toast(r.copied ? `${r.copied} shift(s) copied` : "Nothing to copy (or the shifts are already there)");
      route();
    });
  },
});

// ---------- clock-in tablet ----------

registerView("kiosk", {
  title: "Clock in / out",
  icon: "⏱️",
  order: 6.4,
  // Removed from the menu at Goda's request (2026-12-06); staff still clock in on "My work".
  perm: () => false,
  async load(main) {
    const list = await api("/kiosk");
    main.innerHTML = `<div class="page-head"><h1>Clock in / out</h1><span class="spacer"></span><span class="muted" id="kiosk-clock"></span></div>
      <p class="muted">Leave this page open on the counter tablet. Staff tap their name and enter their PIN.</p>
      <div class="kiosk-grid">${list.map((e) => `<button class="kiosk-btn ${e.clocked_in ? "in" : ""}" data-k="${e.id}">${esc(e.preferred_name || e.full_name)}
        <small>${e.clocked_in ? "Clocked in: tap to clock out" : e.has_pin ? "Tap to clock in" : "No PIN set yet"}</small></button>`).join("") || `<p class="empty">No staff yet.</p>`}</div>`;
    const tick = () => $("#kiosk-clock") && ($("#kiosk-clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    tick();
    clearInterval(window.__kioskTimer);
    window.__kioskTimer = setInterval(tick, 15000);
    $$("[data-k]").forEach((b) =>
      b.addEventListener("click", () => {
        const e = list.find((x) => x.id === Number(b.dataset.k));
        openDialog({
          title: e.preferred_name || e.full_name,
          body: `<label>PIN <input name="pin" type="password" inputmode="numeric" autocomplete="off" required /></label>`,
          submitLabel: e.clocked_in ? "Clock out" : "Clock in",
          onSubmit: async (f) => {
            const r = await api("/kiosk/clock", { method: "POST", body: { employee_id: e.id, pin: f.pin.value } });
            toast(r.action === "in" ? `Clocked in at ${r.in_time}${r.late_mins ? ` (${r.late_mins} min late)` : ""}. Have a good shift!` : `Clocked out at ${r.out_time}. ${fmtNum(r.worked_hours)} hours today. Thank you!`);
            route();
          },
        });
      })
    );
  },
});
