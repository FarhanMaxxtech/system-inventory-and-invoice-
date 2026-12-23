"use strict";
// "My work": the staff member's own page. Roster, leave, attendance and payslips.

registerView("me", {
  title: "My work",
  icon: "🙋",
  nav: true,
  order: 0.5,
  // The owner and managers only need it when their login is linked to a staff record.
  perm: () => !!state.user?.employee_id || !can("dashboard.view"),
  async load(main, [kind, id]) {
    if (kind === "payslip") {
      const s = await api(`/me/payslips/${Number(id)}`);
      main.innerHTML = `<div class="page-head no-print"><a href="#/me" class="btn ghost small">← My work</a><span class="spacer"></span><button class="btn" data-print>Print / save PDF</button></div>${payslipHtml(s)}`;
      return;
    }
    const [me, slips] = await Promise.all([api("/me"), can("me.payslips") ? api("/me/payslips") : []]);
    if (!me.linked) {
      main.innerHTML = `<div class="card"><p>Your login isn't linked to a staff record yet. Ask your manager to link it, then your shifts and leave show here.</p></div>`;
      return;
    }
    const e = me.employee;
    main.innerHTML = `<div class="page-head"><h1>Hi ${esc(e.preferred_name || e.full_name.split(" ")[0])}</h1><span class="spacer"></span><span class="muted">${esc(e.job_title || "")}</span></div>
      <div class="grid-2"><div>
        <h2 class="section">My shifts (next 2 weeks)</h2>
        ${tableHtml([["day", "Date", "date"], ["time", "Time"], ["role", "Role"], ["note", "Note"]],
          me.shifts.map((s) => ({ ...s, time: `${s.start_time}–${s.end_time}${s.break_mins ? ` (${s.break_mins} min break)` : ""}` })), { empty: "No shifts on the roster yet." })}
      </div><div>
        <h2 class="section">My leave this year</h2>
        ${tableHtml([["name", "Leave"], ["entitled", "Entitled", "num"], ["taken", "Taken", "num"], ["pending", "Waiting", "num"], ["balance", "Left", "num"]],
          me.balances.filter((b) => b.entitled != null || b.taken || b.pending).map((b) => ({ ...b, pending: b.pending || null })))}
        <button class="btn" id="ask-leave">Ask for leave</button>
      </div></div>
      ${me.leave.length ? `<h2 class="section">My leave requests</h2>${tableHtml(
        [["type", "Leave"], ["start_date", "From", "date"], ["end_date", "To", "date"], ["days", "Days", "num"], ["st", "Status", "html"], ["act", "", "html"]],
        me.leave.map((r) => ({ ...r, st: badge(...LEAVE_STATUS[r.status]) + (r.decision_note ? `<div class="sub">${esc(r.decision_note)}</div>` : ""),
          act: r.status === "pending" ? `<button class="btn ghost small" data-cancel="${r.id}">Cancel</button>` : "" }))
      )}` : ""}
      ${can("me.payslips") ? `<h2 class="section">My payslips</h2>
      ${tableHtml([["link", "Month", "html"], ["gross", "Gross", "money"], ["net", "Net pay", "money"]],
        slips.map((s) => ({ ...s, link: `<a href="#/me/payslip/${s.id}">${monthName(s.period)}</a>` })), { empty: "No payslips yet." })}` : ""}
      ${can("me.more") ? `<h2 class="section">My attendance (last 31 days)</h2>
      ${tableHtml([["day", "Date", "date"], ["in_time", "In"], ["out_time", "Out"], ["worked_hours", "Hours", "num"], ["st", "Status", "html"]],
        me.attendance.map((a) => ({ ...a, st: badge(...ATT_STATUS[a.status]) })), { empty: "Nothing yet." })}
      <p class="muted small-print">Attendance comes from the time clock. If a day looks wrong, tell your manager.</p>
      <div id="my-eotm"></div>
      <p><button class="btn ghost" id="my-incident">Report an incident or accident</button></p>` : ""}
      ${can("me.payslips") ? `<p class="muted small-print">Bank account on file: ${esc(e.bank_name || "—")} ${esc(e.bank_account || "")}. Tell HR if anything here is wrong.</p>` : ""}`;

    if (can("me.more")) myEotmSection($("#my-eotm"));
    $("#my-incident")?.addEventListener("click", () => incidentDialog());
    $("#ask-leave").addEventListener("click", () => {
      const f = openDialog({
        title: "Ask for leave",
        body: `<label>Leave <select name="leave_type_id">${options(me.leave_types.map((t) => [t.id, t.name]))}</select></label>
          <div class="row"><label>From <input type="date" name="start_date" value="${today()}" required /></label><label>To <input type="date" name="end_date" value="${today()}" required /></label></div>
          <label class="check"><input type="checkbox" name="half_day" /> Half day</label>
          <label>Reason <input name="reason" /></label>
          <label id="mc-field">Medical certificate or document <input type="file" name="doc" accept="application/pdf,image/*" capture="environment" /></label>`,
        submitLabel: "Send request",
        onSubmit: async (form) => {
          const type = me.leave_types.find((t) => t.id === Number(form.leave_type_id.value));
          const file = form.doc.files[0];
          if (type?.needs_document && !file) throw new Error(`Please attach the document for ${type.name}`);
          let document_id;
          if (file) document_id = (await uploadHrFile(isImage(file) ? new File([(await prepareImage(file)).blob], file.name.replace(/\.\w+$/, ".jpg"), { type: "image/jpeg" }) : file, { kind: "mc" })).id;
          await api("/me/leave", { method: "POST", body: { leave_type_id: type.id, start_date: form.start_date.value, end_date: form.end_date.value, half_day: form.half_day.checked, reason: form.reason.value, document_id } });
          toast("Sent. Your manager will be asked to approve it.");
          route();
        },
      });
      const toggle = () => {
        const t = me.leave_types.find((x) => x.id === Number(f.leave_type_id.value));
        $("#mc-field").hidden = !t?.needs_document;
      };
      f.leave_type_id.addEventListener("change", toggle);
      toggle();
    });
    $$("[data-cancel]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/leave-requests/${b.dataset.cancel}/cancel`, { method: "POST" });
      route();
    }));
  },
});
