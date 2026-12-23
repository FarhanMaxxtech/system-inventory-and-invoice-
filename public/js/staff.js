"use strict";
// Staff records, leave approvals, attendance review, public holidays and leave types.

const EMP_TYPE_LABELS = { permanent: "Permanent", contract: "Contract", part_time: "Part-time", casual: "Casual", probation: "Probation" };
const CITIZEN_LABELS = { citizen: "Malaysian citizen", pr: "Permanent resident", foreign: "Foreign worker" };
const MARITAL_LABELS = { single: "Single / divorced / widowed", married_spouse_not_working: "Married, spouse not working", married_spouse_working: "Married, spouse working" };
const DAY_TYPES = { normal: "Normal day", rest_day: "Rest day", public_holiday: "Public holiday" };
const ATT_STATUS = { open: ["No clock-out", "warn"], pending: ["To approve", "warn"], approved: ["Approved", "ok"], rejected: ["Rejected", "bad"] };
const LEAVE_STATUS = { pending: ["Waiting", "warn"], approved: ["Approved", "ok"], rejected: ["Rejected", "bad"], cancelled: ["Cancelled", ""] };
const staffTab = { tab: "list" };
const monthStartMY = () => today().slice(0, 8) + "01";

registerView("staff", {
  title: "Staff",
  icon: "🧑‍🍳",
  nav: true,
  order: 6.2,
  perm: ["hr.view", "leave.approve", "attendance.approve"],
  async load(main, [kind, id]) {
    if (kind === "emp") return employeePage(main, id === "new" ? null : Number(id));
    if (["list", "leave", "attendance", "setup"].includes(kind)) staffTab.tab = kind;
    if (staffTab.tab === "list" && !can("hr.view")) staffTab.tab = can("leave.approve") ? "leave" : "attendance";
    return staffHome(main);
  },
});

async function staffHome(main) {
  const tabs = [
    ["list", "Staff", can("hr.view")],
    ["leave", "Leave", can("leave.approve") || can("hr.view")],
    ["attendance", "Attendance", can("attendance.approve") || can("hr.view")],
    ["setup", "Holidays & leave types", can("hr.view")],
  ].filter((t) => t[2]);
  main.innerHTML = `<div class="page-head"><h1>Staff</h1><span class="spacer"></span>
      ${staffTab.tab === "list" && can("hr.edit") ? `<a class="btn primary" href="#/staff/emp/new">+ New staff member</a>` : ""}
      ${staffTab.tab === "leave" && can("hr.edit") ? `<button class="btn primary" id="add-leave">+ Record leave</button>` : ""}
      ${staffTab.tab === "attendance" && can("attendance.approve") ? `<button class="btn primary" id="upload-att">Upload attendance file</button>` : ""}</div>
    <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${staffTab.tab === k ? "active" : ""}" href="#/staff/${k}">${l}</a>`).join("")}</div>
    <div id="s-body"><p class="muted">Loading…</p></div>`;
  const body = $("#s-body");
  if (staffTab.tab === "leave") return leaveTab(body);
  if (staffTab.tab === "attendance") return attendanceTab(body);
  if (staffTab.tab === "setup") return setupTab(body);
  const list = await api("/employees?all=1");
  const pay = can("hr.pay");
  const cols = [["emp_no", "No"], ["link", "Name", "html"], ["job_title", "Job"], ["department", "Department"], ["type", "Type"], ["st", "Status", "html"], ["username", "Login"]];
  if (pay) cols.push(["paytxt", "Pay", "numhtml"]);
  body.innerHTML = tableHtml(
    cols,
    list.map((e) => ({
      ...e,
      link: `<a href="#/staff/emp/${e.id}">${esc(e.full_name)}</a>${e.preferred_name ? ` <span class="muted">(${esc(e.preferred_name)})</span>` : ""}`,
      type: EMP_TYPE_LABELS[e.employment_type],
      st: e.status === "active" ? badge("Active", "ok") : badge(label(e.status)),
      paytxt: pay ? `${fmtMoney(e.basic_pay)}<div class="sub">per ${e.pay_basis === "monthly" ? "month" : e.pay_basis === "daily" ? "day" : "hour"}</div>` : "",
    })),
    { empty: "No staff yet. Add your first staff member." }
  );
}

// ---------- one staff member ----------

const field = (name, lbl, value, attrs = "") => `<label>${lbl} <input name="${name}" value="${esc(value ?? "")}" ${attrs} /></label>`;
const check = (name, lbl, on) => `<label class="check"><input type="checkbox" name="${name}" ${on ? "checked" : ""} /> ${lbl}</label>`;

async function employeePage(main, id) {
  const [e, users] = await Promise.all([id ? api(`/employees/${id}`) : { citizenship: "citizen", employment_type: "permanent", pay_basis: "monthly", normal_hours_per_day: 8, work_days_per_week: 6, socso_24h: true, tax_resident: true, tax_marital: "single", fixed_allowances: [] }, can("users.manage") ? api("/users") : null]);
  const edit = can("hr.edit");
  const pay = can("hr.pay");
  const ro = edit ? "" : "disabled";
  main.innerHTML = `<div class="page-head"><a href="#/staff/list" class="btn ghost small">← Staff</a><h1>${id ? esc(e.full_name) : "New staff member"}</h1>
      ${id ? `<span class="muted">${esc(e.emp_no)}</span>` : ""}</div>
    <form id="emp-form" class="card emp-form">
      <fieldset ${ro}><legend>Personal</legend>
        <div class="row">${field("full_name", "Full name (as on IC / passport)", e.full_name, "required")}${field("preferred_name", "Preferred name", e.preferred_name)}</div>
        ${"ic_no" in e || !id ? `<div class="row">${field("ic_no", "IC / passport no", e.ic_no)}${field("dob", "Date of birth", e.dob, 'type="date"')}
          <label>Citizenship <select name="citizenship">${options(Object.entries(CITIZEN_LABELS), e.citizenship)}</select></label></div>` : ""}
        <div class="row">${field("phone", "Phone", e.phone)}${field("email", "Email", e.email, 'type="email"')}</div>
        ${"address" in e || !id ? `<label>Address <textarea name="address" rows="2">${esc(e.address || "")}</textarea></label>` : ""}
        <div class="row">${field("emergency_name", "Emergency contact", e.emergency_name)}${field("emergency_phone", "Emergency phone", e.emergency_phone)}</div>
      </fieldset>
      <fieldset ${ro}><legend>Job</legend>
        <div class="row">${field("emp_no", "Employee no (blank = automatic)", e.emp_no)}${field("job_title", "Job title", e.job_title)}${field("department", "Department", e.department, 'list="dept-list"')}</div>
        <datalist id="dept-list">${["Bar", "Kitchen", "Front of house", "Management", "Admin"].map((d) => `<option value="${d}">`).join("")}</datalist>
        <div class="row">${field("outlet", "Outlet", e.outlet)}${field("manager_name", "Reports to", e.manager_name)}
          <label>Type <select name="employment_type">${options(Object.entries(EMP_TYPE_LABELS), e.employment_type)}</select></label></div>
        <div class="row">${field("start_date", "Start date", e.start_date, 'type="date"')}${field("confirm_date", "Confirmed on", e.confirm_date, 'type="date"')}${field("end_date", "Last day", e.end_date, 'type="date"')}
          <label>Status <select name="status">${options([["active", "Active"], ["resigned", "Resigned"], ["terminated", "Terminated"]], e.status || "active")}</select></label></div>
        <div class="row">${field("normal_hours_per_day", "Normal hours a day", e.normal_hours_per_day, 'type="number" step="0.5" min="1"')}${field("work_days_per_week", "Work days a week", e.work_days_per_week, 'type="number" step="0.5" min="1"')}
          ${users ? `<label>Login for this person <select name="user_id">${options(users.map((u) => [u.id, `${u.username}${u.full_name ? " (" + u.full_name + ")" : ""}`]), e.user_id, { blank: "No login" })}</select></label>` : ""}</div>
      </fieldset>
      ${pay ? `<fieldset ${ro}><legend>Pay</legend>
        <div class="row"><label>Paid by <select name="pay_basis">${options([["monthly", "Month"], ["daily", "Day"], ["hourly", "Hour"]], e.pay_basis)}</select></label>
          ${field("basic_pay", "Basic pay (RM)", e.basic_pay, 'type="number" step="0.01" min="0"')}
          ${id ? field("effective_date", "Pay change starts", today(), 'type="date"') : ""}${id ? field("change_note", "Reason for change", "") : ""}</div>
        <div class="sub-head">Fixed monthly allowances</div>
        <div id="allow-rows">${(e.fixed_allowances || []).concat([{}]).map(allowanceRow).join("")}</div>
        <button type="button" class="btn ghost small" id="add-allow" ${ro}>+ Allowance</button>
        <div class="row">${field("bank_name", "Bank", e.bank_name)}${field("bank_account", "Account no", e.bank_account)}</div>
      </fieldset>
      <fieldset ${ro}><legend>EPF, SOCSO, EIS and tax</legend>
        <div class="row">${field("epf_no", "EPF (KWSP) no", e.epf_no)}${field("socso_no", "SOCSO (PERKESO) no", e.socso_no)}${field("tax_no", "Income tax no", e.tax_no)}</div>
        <div class="row">${field("epf_extra_pct", "Extra EPF the employee chose (%)", e.epf_extra_pct || 0, 'type="number" step="0.5" min="0"')}
          <label>Tax status <select name="tax_marital">${options(Object.entries(MARITAL_LABELS), e.tax_marital)}</select></label>
          ${field("tax_children", "Children for tax relief", e.tax_children || 0, 'type="number" step="0.5" min="0"')}</div>
        <div class="row">${field("tax_extra_relief", "Other yearly reliefs claimed, TP1 (RM)", e.tax_extra_relief || 0, 'type="number" step="0.01" min="0"')}
          ${field("tax_zakat_monthly", "Zakat paid through salary (RM/month)", e.tax_zakat_monthly || 0, 'type="number" step="0.01" min="0"')}</div>
        <div class="row">${field("prev_employer_income", "This year at previous employer, TP3: pay (RM)", e.prev_employer_income || 0, 'type="number" step="0.01" min="0"')}
          ${field("prev_employer_epf", "EPF (RM)", e.prev_employer_epf || 0, 'type="number" step="0.01" min="0"')}${field("prev_employer_pcb", "PCB (RM)", e.prev_employer_pcb || 0, 'type="number" step="0.01" min="0"')}</div>
        ${check("tax_resident", "Tax resident in Malaysia (182 days or more)", e.tax_resident !== false)}
        ${check("socso_24h", "SOCSO 24-hour protection (staff pays 0.75%; untick only if they opted out)", e.socso_24h !== false)}
        ${check("eis_exempt", "Not covered by EIS (e.g. started work at 57 or older)", e.eis_exempt)}
        ${check("tax_disabled", "Employee is disabled (OKU)", e.tax_disabled)}${check("tax_spouse_disabled", "Spouse is disabled (OKU)", e.tax_spouse_disabled)}
      </fieldset>` : ""}
      ${"notes" in e || !id ? `<label>Notes <textarea name="notes" rows="2" ${ro}>${esc(e.notes || "")}</textarea></label>` : ""}
      <p class="error" hidden></p>
      ${edit ? `<div class="dialog-actions">${id ? `<button type="button" class="btn ghost" id="set-pin">${e.has_pin ? "Change" : "Set"} clock-in PIN</button><button type="button" class="btn ghost danger" id="del-emp">Delete staff</button>` : ""}<span class="spacer"></span><button class="btn primary">Save</button></div>` : ""}
    </form>
    ${id ? `<div class="grid-2">
      <div><h2 class="section">Leave this year</h2>${tableHtml(
        [["name", "Leave"], ["entitled", "Entitled", "numhtml"], ["adjustments", "Adjusted", "num"], ["taken", "Taken", "num"], ["pending", "Waiting", "num"], ["balance", "Left", "numhtml"]],
        e.leave.map((l) => ({ ...l, adjustments: l.adjustments || null, pending: l.pending || null, entitled: l.entitled == null ? "No limit" : fmtNum(l.entitled), balance: l.balance == null ? "—" : fmtNum(l.balance) }))
      )}${edit ? `<button class="btn ghost small" id="adj-leave">Adjust a balance</button>` : ""}</div>
      <div><h2 class="section">History</h2>${tableHtml(
        [["effective_date", "Date", "date"], ["kindtxt", "What"], ["text", "Details"], ["created_by", "By"]],
        e.events.map((v) => ({ ...v, kindtxt: label(v.kind), text: eventText(v) })),
        { empty: "Nothing recorded yet." }
      )}${edit ? `<button class="btn ghost small" id="add-event">Add a note</button>` : ""}</div>
    </div>
    <div id="emp-training"></div>
    ${can("hr.files") ? `<h2 class="section">Files (contract, IC / permit, certificates)</h2>
      ${tableHtml([["link", "File", "html"], ["kindtxt", "Kind"], ["uploaded_by", "Added by"], ["created_at", "Added", "date"]],
        e.documents.map((d) => ({ ...d, link: `<a href="#" data-file="${d.id}">${esc(d.filename)}</a>`, kindtxt: label(d.doc_kind) })), { empty: "No files yet." })}
      <div class="row-btns"><select id="file-kind">${options([...(pay ? [["contract", "Contract"]] : []), ["ic", "IC / passport / permit"], ["certificate", "Certificate"], ["policy", "Signed policy"], ["mc", "Medical certificate"], ["other", "Other"]], pay ? "contract" : "ic")}</select>
      <label class="btn">Add file<input type="file" id="file-in" accept="application/pdf,image/*" hidden /></label></div>` : ""}` : ""}`;

  const form = $("#emp-form");
  $("#add-allow")?.addEventListener("click", () => $("#allow-rows").insertAdjacentHTML("beforeend", allowanceRow({})));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    const body = {};
    for (const [k, v] of fd.entries()) if (!k.startsWith("al_")) body[k] = v;
    for (const k of ["socso_24h", "eis_exempt", "tax_resident", "tax_disabled", "tax_spouse_disabled"]) if (form[k]) body[k] = form[k].checked;
    if (pay) body.fixed_allowances = $$(".allow-row", form).map((r) => ({ name: $("[name=al_name]", r).value, amount: $("[name=al_amount]", r).value, code: $("[name=al_code]", r).value }));
    if (body.user_id === "") body.user_id = null;
    try {
      const saved = await api(id ? `/employees/${id}` : "/employees", { method: id ? "PUT" : "POST", body });
      toast("Saved");
      if (id) route();
      else go(`#/staff/emp/${saved.id}`);
    } catch (ex) {
      showFormError(form, ex.message);
    }
  });
  $("#del-emp")?.addEventListener("click", async () => {
    const name = e.preferred_name || e.full_name;
    const ok = await confirmDialog(
      "Delete staff profile?",
      `Delete ${name} for good? Their roster, attendance, leave, files and history are removed too. Payslips from approved or locked payrolls are kept. If they just left, setting Status to Resigned keeps everything instead. This can't be undone.`,
      { okLabel: "Delete" }
    );
    if (!ok) return;
    try {
      await api(`/employees/${id}`, { method: "DELETE" });
      toast(`${name} deleted`);
      go("#/staff/list");
    } catch (ex) {
      toast(ex.message, true);
    }
  });
  $("#set-pin")?.addEventListener("click", () =>
    openDialog({
      title: "Clock-in PIN",
      body: `<p class="muted">Used on the clock-in tablet. 4 to 6 digits. Tell ${esc(e.preferred_name || e.full_name)} in person.</p>
        <label>PIN <input name="pin" inputmode="numeric" pattern="[0-9]{4,6}" required /></label>`,
      onSubmit: async (f) => {
        await api(`/employees/${id}/pin`, { method: "POST", body: { pin: f.pin.value } });
        toast("PIN saved");
        route();
      },
    })
  );
  $("#add-event")?.addEventListener("click", () =>
    openDialog({
      title: "Add to history",
      body: `<div class="row"><label>What <select name="kind">${options([["note", "Note"], ["training", "Training"], ["disciplinary", "Disciplinary"], ["promotion", "Promotion"], ["transfer", "Transfer"], ["contract", "Contract change"]], "note")}</select></label>
        ${field("effective_date", "Date", today(), 'type="date"')}</div>
        <label>Details <textarea name="note" rows="3" required></textarea></label>`,
      onSubmit: async (f) => {
        await api(`/employees/${id}/events`, { method: "POST", body: { kind: f.kind.value, effective_date: f.effective_date.value, note: f.note.value } });
        route();
      },
    })
  );
  $("#adj-leave")?.addEventListener("click", () =>
    openDialog({
      title: "Adjust leave balance",
      body: `<p class="muted">Add days carried forward or granted (e.g. 2), or take days away (e.g. -1).</p>
        <div class="row"><label>Leave <select name="leave_type_id">${options(e.leave.map((l) => [l.leave_type_id, l.name]))}</select></label>
        ${field("days", "Days", "", 'type="number" step="0.5" required')}${field("year", "Year", today().slice(0, 4), 'type="number"')}</div>
        ${field("reason", "Reason", "")}`,
      onSubmit: async (f) => {
        await api("/leave-adjustments", { method: "POST", body: { employee_id: id, leave_type_id: f.leave_type_id.value, days: f.days.value, year: f.year.value, reason: f.reason.value } });
        route();
      },
    })
  );
  if (id && $("#emp-training")) trainingSection($("#emp-training"), e);
  $$("[data-file]").forEach((a) => a.addEventListener("click", (ev) => (ev.preventDefault(), openHrFile(a.dataset.file).catch((x) => toast(x.message, true)))));
  $("#file-in")?.addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      await uploadHrFile(file, { employeeId: id, kind: $("#file-kind").value });
      toast("File added");
      route();
    } catch (ex) {
      toast(ex.message, true);
    }
  });
}

function allowanceRow(a) {
  return `<div class="row allow-row">
    <label>Allowance <input name="al_name" value="${esc(a.name || "")}" placeholder="e.g. Meal allowance" /></label>
    <label>RM a month <input name="al_amount" type="number" step="0.01" min="0" value="${a.amount ?? ""}" /></label>
    <label>Kind <select name="al_code">${options([["allowance", "Normal (EPF, SOCSO, tax)"], ["travel_allowance", "Travel (no EPF/SOCSO)"]], a.code || "allowance")}</select></label></div>`;
}

function eventText(v) {
  if (v.note && !v.details) return v.note;
  const parts = Object.entries(v.details || {}).map(([k, c]) =>
    c && typeof c === "object" && "to" in c ? `${label(k)}: ${c.from ?? "—"} → ${c.to ?? "—"}` : c && typeof c === "object" ? `${label(k)} changed` : `${label(k)}: ${c ?? "—"}`
  );
  return parts.join("; ") + (v.note ? ` (${v.note})` : "");
}

// ---------- leave ----------

async function leaveTab(body) {
  const [list, types] = await Promise.all([api("/leave-requests"), api("/leave-types")]);
  const decide = can("leave.approve");
  body.innerHTML = tableHtml(
    [["full_name", "Staff"], ["type", "Leave"], ["start_date", "From", "date"], ["end_date", "To", "date"], ["days", "Days", "num"], ["reasontxt", "Reason", "html"],
      ["st", "Status", "html"], ["act", "", "html"]],
    list.map((r) => ({
      ...r,
      reasontxt: `${esc(r.reason || "")}${r.document_id ? ` <a href="#" data-file="${r.document_id}">📎 ${esc(r.document_name || "file")}</a>` : ""}${r.decision_note ? `<div class="sub">${esc(r.decided_by)}: ${esc(r.decision_note)}</div>` : ""}`,
      st: badge(...LEAVE_STATUS[r.status]),
      act: r.status === "pending" && decide
        ? `<button class="btn small" data-decide="${r.id}">Approve / reject</button>`
        : r.status === "approved" && can("hr.edit") ? `<button class="btn ghost small" data-cancel="${r.id}">Cancel</button>` : "",
    })),
    { empty: "No leave requests yet." }
  );
  $$("[data-file]", body).forEach((a) => a.addEventListener("click", (ev) => (ev.preventDefault(), openHrFile(a.dataset.file).catch((x) => toast(x.message, true)))));
  $$("[data-decide]", body).forEach((b) =>
    b.addEventListener("click", () => {
      const r = list.find((x) => x.id === Number(b.dataset.decide));
      openDialog({
        title: `${r.full_name}: ${r.type}`,
        body: `<p>${fmtDate(r.start_date)}${r.end_date !== r.start_date ? ` to ${fmtDate(r.end_date)}` : ""} · ${fmtNum(r.days)} day(s)</p>
          ${r.reason ? `<p class="muted">${esc(r.reason)}</p>` : ""}
          <label>Comment (optional) <input name="note" /></label>${check("allow_over", "Approve anyway if it goes over their balance", false)}`,
        submitLabel: "Approve",
        actions: [{ label: "Reject", cls: "danger", onClick: async (f) => {
          await api(`/leave-requests/${r.id}/decide`, { method: "POST", body: { decision: "reject", note: f.note.value } });
          toast("Rejected");
          route();
        } }],
        onSubmit: async (f) => {
          await api(`/leave-requests/${r.id}/decide`, { method: "POST", body: { decision: "approve", note: f.note.value, allow_over: f.allow_over.checked } });
          toast("Approved");
          route();
        },
      });
    })
  );
  $$("[data-cancel]", body).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!(await confirmDialog("Cancel leave", "Cancel this approved leave? The days go back to their balance.", { okLabel: "Cancel leave" }))) return;
      await api(`/leave-requests/${b.dataset.cancel}/cancel`, { method: "POST" });
      route();
    })
  );
  $("#add-leave")?.addEventListener("click", async () => {
    const emps = await api("/employees");
    openDialog({
      title: "Record leave",
      body: `<div class="row"><label>Staff <select name="employee_id" required>${options(emps.map((e) => [e.id, e.full_name]), null, { blank: "Choose…" })}</select></label>
        <label>Leave <select name="leave_type_id">${options(types.filter((t) => t.active).map((t) => [t.id, t.name]))}</select></label></div>
        <div class="row">${field("start_date", "From", today(), 'type="date" required')}${field("end_date", "To", today(), 'type="date" required')}${field("days", "Days (blank = count them)", "", 'type="number" step="0.5" min="0.5"')}</div>
        ${check("half_day", "Half day", false)}${field("reason", "Reason", "")}`,
      onSubmit: async (f) => {
        await api("/leave-requests", { method: "POST", body: { employee_id: f.employee_id.value, leave_type_id: f.leave_type_id.value, start_date: f.start_date.value, end_date: f.end_date.value, days: f.days.value || undefined, half_day: f.half_day.checked, reason: f.reason.value } });
        toast("Leave recorded. Approve it in the list.");
        route();
      },
    });
  });
}

// ---------- attendance ----------

const attFilter = { from: null, to: null, status: "pending" };

async function attendanceTab(body) {
  attFilter.from ||= monthStartMY();
  attFilter.to ||= today();
  const q = new URLSearchParams({ from: attFilter.from, to: attFilter.to, ...(attFilter.status ? { status: attFilter.status } : {}) });
  const list = await api(`/attendance?${q}`);
  const approve = can("attendance.approve");
  body.innerHTML = `<div class="filters">
      <label>From <input type="date" id="af-from" value="${attFilter.from}" /></label><label>To <input type="date" id="af-to" value="${attFilter.to}" /></label>
      <label>Show <select id="af-status">${options([["pending", "To approve"], ["open", "No clock-out"], ["approved", "Approved"], ["rejected", "Rejected"]], attFilter.status, { blank: "All" })}</select></label></div>
    <div class="table-wrap"><table><thead><tr>${approve ? `<th><input type="checkbox" id="att-all" /></th>` : ""}<th>Date</th><th>Staff</th><th>Shift</th><th>In</th><th>Out</th>
      <th class="num">Hours</th><th class="num">Extra hrs</th><th>Day</th><th>Notes</th><th>Status</th></tr></thead>
    <tbody>${list.length ? list.map((a) => `<tr>
      ${approve ? `<td><input type="checkbox" class="att-pick" value="${a.id}" ${a.status === "open" || a.payroll_run_id ? "disabled" : ""} /></td>` : ""}
      <td>${fmtDate(a.day)}</td><td>${esc(a.full_name)}</td><td>${a.shift_start ? `${a.shift_start}–${a.shift_end}` : '<span class="muted">none</span>'}</td>
      <td>${a.in_time || ""}${a.late_mins ? ` <span class="badge warn">${a.late_mins}m late</span>` : ""}</td>
      <td>${a.out_time || '<span class="badge warn">missing</span>'}${a.early_mins ? ` <span class="badge warn">${a.early_mins}m early</span>` : ""}</td>
      <td class="num">${fmtNum(a.worked_hours)}</td><td class="num">${a.day_type === "normal" ? fmtNum(a.ot_hours || null) : fmtNum(a.worked_hours)}</td>
      <td>${a.day_type === "normal" ? "" : badge(DAY_TYPES[a.day_type], "warn")}</td>
      <td>${a.correction ? `<span class="badge warn">Correction asked</span> ${esc(a.correction.reason)}` : esc(a.note || "")}</td>
      <td>${badge(...ATT_STATUS[a.status])}${a.payroll_run_id ? " " + badge("Paid") : ""}</td></tr>`).join("") : `<tr><td colspan="11" class="empty">Nothing here. Upload the file from your time clock to add days.</td></tr>`}</tbody></table></div>
    ${approve && list.length ? `<div class="dialog-actions"><span class="muted">Tick days, then</span><span class="spacer"></span><button class="btn danger" id="att-reject">Reject</button><button class="btn primary" id="att-approve">Approve</button></div>` : ""}
    <p class="muted small-print">To fix a day, correct it in the time clock file and upload it again: days not yet paid are replaced. Only approved days are paid. Extra hours on normal days are paid as overtime; rest days and public holidays follow the Employment Act rates in Payroll → Rates.</p>`;
  const reload = () => {
    attFilter.from = $("#af-from").value;
    attFilter.to = $("#af-to").value;
    attFilter.status = $("#af-status").value;
    attendanceTab(body);
  };
  ["#af-from", "#af-to", "#af-status"].forEach((s) => $(s).addEventListener("change", reload));
  $("#att-all")?.addEventListener("change", (ev) => $$(".att-pick:not(:disabled)").forEach((c) => (c.checked = ev.target.checked)));
  $$(".att-pick").forEach((c) => c.addEventListener("click", (ev) => ev.stopPropagation()));
  const bulk = async (reject) => {
    const ids = $$(".att-pick:checked").map((c) => Number(c.value));
    if (!ids.length) return toast("Tick the days first", true);
    const r = await api("/attendance/approve", { method: "POST", body: { ids, reject } });
    toast(`${r.updated} day(s) ${reject ? "rejected" : "approved"}`);
    attendanceTab(body);
  };
  $("#att-approve")?.addEventListener("click", () => bulk(false));
  $("#att-reject")?.addEventListener("click", () => bulk(true));
  $("#upload-att")?.addEventListener("click", () => uploadAttendance(() => attendanceTab(body)));
}

// ---------- attendance file upload ----------

/** Read a CSV / Excel file into rows of text. Dates from Excel come out as "YYYY-MM-DD HH:MM:SS". */
async function readSheetFile(file) {
  const name = file.name.toLowerCase();
  if (/\.xls$/.test(name)) throw new Error("This is an old Excel file (.xls). Open it in Excel and use Save As → Excel Workbook (.xlsx) or CSV, then upload that.");
  if (/\.xlsx$/.test(name)) {
    if (!window.readXlsxFile) await loadScript("/vendor/xlsx/read-excel-file.min.js");
    const sheets = await window.readXlsxFile(file);
    const list = Array.isArray(sheets) && sheets[0]?.data ? sheets.map((s) => s.data) : [sheets];
    const best = list.sort((a, b) => b.length - a.length)[0] || [];
    const p2 = (n) => String(n).padStart(2, "0");
    const cell = (v) => {
      if (v == null) return "";
      if (v instanceof Date) {
        const t = `${p2(v.getUTCHours())}:${p2(v.getUTCMinutes())}:${p2(v.getUTCSeconds())}`;
        if (v.getUTCFullYear() < 1901) return t;
        const d = `${v.getUTCFullYear()}-${p2(v.getUTCMonth() + 1)}-${p2(v.getUTCDate())}`;
        return t === "00:00:00" ? d : `${d} ${t}`;
      }
      return String(v);
    };
    return best.map((r) => r.map(cell));
  }
  const textData = (await file.text()).replace(/^﻿/, "");
  const first = textData.split(/\r?\n/, 1)[0];
  const sep = [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], val = "", q = false;
  for (let i = 0; i < textData.length; i++) {
    const ch = textData[i];
    if (q) {
      if (ch === '"' && textData[i + 1] === '"') (val += '"'), i++;
      else if (ch === '"') q = false;
      else val += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) row.push(val), (val = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && textData[i + 1] === "\n") i++;
      row.push(val), rows.push(row), (row = []), (val = "");
    } else val += ch;
  }
  if (val || row.length) row.push(val), rows.push(row);
  return rows;
}

function uploadAttendance(done) {
  let rows = null, plan = null, filename = "";
  openDialog({
    title: "Upload attendance file",
    wide: true,
    submitLabel: "Add to attendance",
    body: `<p class="muted">Export the attendance from your fingerprint / time clock machine (or its software) and choose the file here.
        CSV and Excel (.xlsx) files work. The file needs a staff ID or name, and the date and time of each clock in and out.</p>
      <label>Attendance file <input type="file" name="file" accept=".csv,.txt,.tsv,.xlsx,.xls,text/csv" required /></label>
      <div id="att-preview"></div>`,
    onSubmit: async (f) => {
      if (!plan) throw new Error("Choose the file first");
      const map = Object.fromEntries($$("[data-person]", f).map((s) => [s.dataset.person, Number(s.value) || 0]));
      const r = await api("/attendance/import", {
        method: "POST",
        body: { rows, map, filename, replace: f.replace.checked, approve: f.approve.checked, default_break_mins: f.default_break.value },
      });
      const notes = [];
      if (r.missing_out) notes.push(`${r.missing_out} with no clock-out`);
      if (r.skipped.no_staff) notes.push(`${r.skipped.no_staff} left out (no staff chosen)`);
      if (r.skipped.paid) notes.push(`${r.skipped.paid} already paid, not changed`);
      if (r.skipped.kept) notes.push(`${r.skipped.kept} already there, kept`);
      toast(`${r.added} day(s) added${notes.length ? ": " + notes.join(", ") : ""}`);
      attFilter.from = r.from;
      attFilter.to = r.to;
      attFilter.status = f.approve.checked ? "" : "pending";
      done();
    },
  });
  const form = $("#dialog form");
  const box = $("#att-preview", form);
  const render = () => {
    const unmatched = plan.people.filter((p) => !p.employee_id).length;
    const staffOpts = (sel) => options(plan.employees.map((e) => [e.id, `${e.full_name}${e.emp_no ? ` (${e.emp_no})` : ""}${e.active ? "" : " – left"}`]), sel, { blank: "Leave out" });
    const recs = plan.records;
    const byEmp = Object.fromEntries(plan.employees.map((e) => [e.id, e.full_name]));
    box.innerHTML = `<div class="checks">Found <strong>${recs.length}</strong> day(s) for <strong>${plan.people.length}</strong> person(s), ${fmtDate(plan.from)} to ${fmtDate(plan.to)}.
        <div class="sub">Read as ${plan.layout === "punch" ? "one row per clock-in/out" : "one row per day"}${plan.month_first ? ", dates month-first" : ""}${plan.skipped ? ` · ${plan.skipped} row(s) without a usable date or time were skipped` : ""}.</div></div>
      <h3>Who is who ${unmatched ? `<span class="badge warn">${unmatched} to match</span>` : ""}</h3>
      <p class="muted">Matched by staff number or name. Pick the right person for anyone not matched; it's remembered for next time.</p>
      <div class="table-wrap"><table><thead><tr><th>In the file</th><th>Staff member</th></tr></thead><tbody>
        ${plan.people.map((p) => `<tr><td>${esc(p.id_text || "")}${p.id_text && p.name ? " · " : ""}${esc(p.name || "")}</td>
          <td><select data-person="${esc(p.key)}">${staffOpts(p.employee_id)}</select></td></tr>`).join("")}</tbody></table></div>
      <h3>Days</h3>
      <div class="table-wrap" style="max-height:260px;overflow:auto"><table><thead><tr><th>Date</th><th>Person</th><th>In</th><th>Out</th><th class="num">Break</th><th></th></tr></thead><tbody>
        ${recs.slice(0, 300).map((r) => `<tr><td>${fmtDate(r.day)}</td><td>${esc(byEmp[r.employee_id] || r.name || r.id_text)}</td><td>${r.in_time}</td>
          <td>${r.out_time || '<span class="badge warn">missing</span>'}</td><td class="num">${r.break_mins ?? ""}</td>
          <td>${r.existing === "paid" ? badge("Already paid") : r.existing ? badge("Already there", "warn") : ""}</td></tr>`).join("")}
        ${recs.length > 300 ? `<tr><td colspan="6" class="muted">…and ${recs.length - 300} more</td></tr>` : ""}</tbody></table></div>
      <label>Break when the file doesn't show one (minutes; a rostered shift's break is used first) <input type="number" name="default_break" min="0" value="60" /></label>
      <label class="check"><input type="checkbox" name="replace" checked /> Replace days already in the system for these people (days in a locked payroll are never changed)</label>
      <label class="check"><input type="checkbox" name="approve" /> Approve them straight away (otherwise they wait in "To approve")</label>`;
  };
  form.file.addEventListener("change", async () => {
    const file = form.file.files[0];
    plan = rows = null;
    showFormError(form, "");
    if (!file) return (box.innerHTML = "");
    box.innerHTML = `<p class="muted">Reading ${esc(file.name)}…</p>`;
    try {
      filename = file.name;
      rows = await readSheetFile(file);
      plan = await api("/attendance/import/preview", { method: "POST", body: { rows } });
      render();
    } catch (e) {
      box.innerHTML = "";
      rows = null;
      showFormError(form, e.message);
    }
  });
}

// ---------- holidays & leave types ----------

async function setupTab(body) {
  const year = Number(today().slice(0, 4));
  const [hols, nextHols, types] = await Promise.all([api(`/holidays?year=${year}`), api(`/holidays?year=${year + 1}`), api("/leave-types")]);
  const edit = can("hr.edit");
  body.innerHTML = `<div class="grid-2"><div>
      <h2 class="section">Public holidays</h2>
      <p class="muted">Add the holidays your outlet observes (national and state). Work on these days is paid at holiday rates.</p>
      ${tableHtml([["day", "Date", "date"], ["name", "Holiday"], ["del", "", "html"]],
        hols.concat(nextHols).map((h) => ({ ...h, del: edit ? `<button class="btn ghost small" data-del-hol="${h.day}">Remove</button>` : "" })), { empty: "No holidays added yet." })}
      ${edit ? `<form id="hol-form" class="row"><label>Date <input type="date" name="day" required /></label><label>Name <input name="name" required /></label><button class="btn">Add</button></form>` : ""}
    </div><div>
      <h2 class="section">Leave types</h2>
      ${tableHtml([["name", "Leave"], ["paidtxt", "Paid"], ["ent", "Days a year"], ["doc", "Needs a document"], ["act", "", "html"]],
        types.map((t) => ({
          ...t, paidtxt: t.paid ? "Yes" : "No", doc: t.needs_document ? "Yes" : "",
          ent: Array.isArray(t.entitlement) ? t.entitlement.map((x) => (x.years ? `${x.days} after ${x.years} yrs` : `${x.days}`)).join(", ") : "No limit",
          act: edit ? `<button class="btn ghost small" data-lt="${t.id}">Edit</button>` : "",
        })))}
      ${edit ? `<button class="btn ghost small" id="new-lt">+ Leave type</button>` : ""}
      <p class="muted small-print">Starting values are the Employment Act minimums. Annual leave is pro-rated in the year someone joins.</p>
    </div></div>`;
  $("#hol-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    await api("/holidays", { method: "POST", body: { day: f.day.value, name: f.name.value } }).catch((x) => toast(x.message, true));
    setupTab(body);
  });
  $$("[data-del-hol]", body).forEach((b) => b.addEventListener("click", async () => {
    await api(`/holidays/${b.dataset.delHol}`, { method: "DELETE" });
    setupTab(body);
  }));
  const ltDialog = (t) =>
    openDialog({
      title: t ? `Edit ${t.name}` : "New leave type",
      body: `<div class="row">${field("code", "Short code", t?.code, "required")}${field("name", "Name", t?.name, "required")}${field("sort", "Order", t?.sort ?? 10, 'type="number"')}</div>
        ${field("tiers", "Days a year by years of service (e.g. 0:8, 2:12, 5:16; blank = no limit)", Array.isArray(t?.entitlement) ? t.entitlement.map((x) => `${x.years}:${x.days}`).join(", ") : "")}
        ${check("paid", "Paid leave", t ? t.paid : true)}${check("needs_document", "Needs a document (e.g. MC)", t?.needs_document)}${check("active", "In use", t ? t.active : true)}`,
      onSubmit: async (f) => {
        const tiers = f.tiers.value.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
          const [years, days] = s.split(":").map(Number);
          return { years: days === undefined ? 0 : years, days: days === undefined ? years : days };
        });
        const b = { code: f.code.value, name: f.name.value, sort: f.sort.value, entitlement: tiers.length ? tiers : null, paid: f.paid.checked, needs_document: f.needs_document.checked, active: f.active.checked };
        await api(t ? `/leave-types/${t.id}` : "/leave-types", { method: t ? "PUT" : "POST", body: b });
        setupTab(body);
      },
    });
  $$("[data-lt]", body).forEach((b) => b.addEventListener("click", () => ltDialog(types.find((t) => t.id === Number(b.dataset.lt)))));
  $("#new-lt")?.addEventListener("click", () => ltDialog(null));
}

async function trainingSection(el, e) {
  const rows = (await api("/training").catch(() => [])).filter((t) => t.employee_id === e.id);
  const edit = can("training.edit");
  el.innerHTML = `<h2 class="section">Training and certificates</h2>
    ${tableHtml([["skill", "Training"], ["completed_on", "Done", "date"], ["exp", "Expires", "html"], ["note", "Note"], ["recorded_by", "By"], ["act", "", "html"]],
      rows.map((t) => ({ ...t, exp: !t.expires_on ? "" : t.expires_on < today() ? badge(`Expired ${fmtDate(t.expires_on)}`, "bad") : fmtDate(t.expires_on),
        act: edit ? `<button class="btn ghost small danger" data-del-tr="${t.id}">Remove</button>` : "" })),
      { empty: "No training recorded yet." })}
    ${edit ? `<button class="btn ghost small" id="add-training">Add training</button>` : ""}`;
  $("#add-training", el)?.addEventListener("click", () =>
    openDialog({
      title: `Training for ${e.preferred_name || e.full_name}`,
      body: `<label>Training <input name="skill" required list="skill-list" placeholder="e.g. Food handler course, Barista level 1" />
          <datalist id="skill-list">${["Food handler course (Kursus Pengendali Makanan)", "Typhoid vaccination", "Barista", "Cash handling", "Fire safety", "First aid", "Opening / closing SOP"].map((x) => `<option value="${x}">`).join("")}</datalist></label>
        <div class="row">${field("completed_on", "Date done", today(), 'type="date"')}${field("expires_on", "Expires (if any)", "", 'type="date"')}</div>
        ${field("note", "Note", "")}`,
      onSubmit: async (f) => {
        await api("/training", { method: "POST", body: { employee_id: e.id, skill: f.skill.value, completed_on: f.completed_on.value, expires_on: f.expires_on.value, note: f.note.value } });
        trainingSection(el, e);
      },
    })
  );
  $$("[data-del-tr]", el).forEach((b) => b.addEventListener("click", async () => {
    if (!(await confirmDialog("Remove this training record?", "This can't be undone.", { okLabel: "Remove" }))) return;
    await api(`/training/${b.dataset.delTr}`, { method: "DELETE" });
    trainingSection(el, e);
  }));
}
