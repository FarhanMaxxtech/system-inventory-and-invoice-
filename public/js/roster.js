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
    const cell = (emp, day) => {
      const shifts = data.shifts.filter((s) => s.employee_id === emp.id && s.day === day);
      const leave = data.leave.filter((l) => l.employee_id === emp.id && l.start_date <= day && l.end_date >= day);
      return `<td class="${edit ? "cell" : ""}" data-emp="${emp.id}" data-day="${day}">
        ${leave.map((l) => `<span class="leave-chip">${esc(l.type)}${l.status === "pending" ? " (asked)" : ""}</span>`).join("")}
        ${shifts.map((s) => `<span class="shift-chip" data-shift="${s.id}">${s.start_time}–${s.end_time}<br><small>${fmtNum(shiftLength(s))}h${shiftOt(s) > 0 ? ` · <span class="ot">${fmtNum(shiftOt(s))}h OT</span>` : ""}</small>${s.role ? `<br><small>${esc(s.role)}</small>` : ""}</span>`).join("")}</td>`;
    };
    const hoursCell = (shifts) => {
      const total = shifts.reduce((a, s) => a + shiftLength(s), 0);
      const ot = shifts.reduce((a, s) => a + shiftOt(s), 0);
      return `<td class="num hours"><strong>${fmtNum(total)}h</strong>${ot > 0 ? `<div class="ot">${fmtNum(ot)}h OT</div>` : `<div class="sub">no OT</div>`}</td>`;
    };
    main.innerHTML = `<div class="page-head"><h1>Roster</h1><span class="spacer"></span>
        <a class="btn ghost" href="#/roster/${addDays(start, -7)}">← Previous week</a>
        <a class="btn ghost" href="#/roster/${mondayOf(today())}">This week</a>
        <a class="btn ghost" href="#/roster/${addDays(start, 7)}">Next week →</a>
        ${edit ? `<button class="btn" id="copy-week">Copy last week into this week</button>` : ""}
        <button class="btn ghost no-print" onclick="window.print()">Print</button></div>
      <p class="muted">Week of ${fmtDate(start)}. A normal shift is ${NORMAL_SHIFT_HOURS} hours including break; time beyond that shows as OT.${edit ? " Click a box to add a shift, or a shift to change it." : ""}</p>
      <div class="table-wrap"><table class="roster"><thead><tr><th>Staff</th>
        ${days.map((d) => `<th class="${hol[d.date] ? "ph" : ""}">${d.dow} ${fmtDate(d.date).replace(/,? \d{4}$/, "")}${hol[d.date] ? `<br><small>${esc(hol[d.date])}</small>` : ""}</th>`).join("")}
        <th class="num">Hours</th></tr></thead>
      <tbody>${data.employees.length ? data.employees.map((e) => `<tr><td class="emp"><strong>${esc(e.preferred_name || e.full_name)}</strong><div class="sub">${esc(e.job_title || e.department || "")}</div></td>
        ${days.map((d) => cell(e, d.date)).join("")}
        ${hoursCell(data.shifts.filter((s) => s.employee_id === e.id))}</tr>`).join("")
        : `<tr><td colspan="9" class="empty">Add staff on the Staff page first.</td></tr>`}</tbody></table></div>`;
    if (!edit) return;
    const empName = (id) => {
      const e = data.employees.find((x) => x.id === id);
      return e ? e.preferred_name || e.full_name : "";
    };
    const shiftDialog = (s, empId, day) => {
      openDialog({
        title: `${empName(s ? s.employee_id : empId)}, ${fmtDate(s ? s.day : day)}`,
        body: `<div class="row"><label>Start <input type="time" name="start_time" required value="${s?.start_time || "09:00"}" /></label>
            <label>End <input type="time" name="end_time" required value="${s?.end_time || "18:00"}" /></label>
            <label>Break (minutes) <input type="number" name="break_mins" min="0" value="${s?.break_mins ?? 60}" /></label></div>
          <div class="extra-hours"><span class="muted">Add extra hours:</span>
            ${[30, 60, 120, 180].map((m) => `<button type="button" class="btn ghost" data-add="${m}">+${m < 60 ? `${m} min` : `${m / 60}h`}</button>`).join("")}
            <strong id="shift-len"></strong></div>
          <div class="row"><label>Role / station <input name="role" value="${esc(s?.role || "")}" placeholder="e.g. Bar, Kitchen, Cashier" /></label>
            <label>Note <input name="note" value="${esc(s?.note || "")}" /></label></div>`,
        actions: s ? [{ label: "Delete shift", cls: "danger", onClick: async () => {
          await api(`/shifts/${s.id}`, { method: "DELETE" });
          route();
        } }] : [],
        onSubmit: async (f) => {
          const body = { employee_id: s ? s.employee_id : empId, day: s ? s.day : day, start_time: f.start_time.value, end_time: f.end_time.value, break_mins: f.break_mins.value, role: f.role.value, note: f.note.value };
          await api(s ? `/shifts/${s.id}` : "/shifts", { method: s ? "PUT" : "POST", body });
          route();
        },
      });
      wireExtraHours();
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
