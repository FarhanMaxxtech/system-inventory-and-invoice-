"use strict";
// Payroll: monthly runs, payslips (view, adjust, print), exports and the statutory rate tables.

const RUN_STATUS = { draft: ["Draft", "warn"], approved: ["Approved", "ok"], locked: ["Locked (final)", "ok"] };
const PAY_ITEMS = [
  ["allowance", "Allowance"], ["travel_allowance", "Travel allowance (no EPF/SOCSO)"], ["commission", "Commission"], ["service_charge", "Service charge"],
  ["incentive", "Incentive"], ["bonus", "Bonus"], ["arrears", "Arrears / back pay"], ["leave_pay", "Paid leave / other pay"], ["overtime", "Overtime (extra)"],
  ["advance", "Advance recovery (deduction)"], ["loan", "Staff loan recovery (deduction)"], ["deduction", "Other deduction"],
];
const STAT_FIELDS = [["epf_ee", "EPF staff"], ["epf_er", "EPF employer"], ["socso_ee", "SOCSO staff"], ["socso_er", "SOCSO employer"], ["socso_24h_ee", "SOCSO 24-hour (staff)"],
  ["eis_ee", "EIS staff"], ["eis_er", "EIS employer"], ["pcb", "PCB (tax)"]];
const monthName = (p) => new Date(p + "-01T00:00:00").toLocaleDateString(undefined, { month: "long", year: "numeric" });

registerView("payroll", {
  title: "Payroll",
  icon: "💰",
  nav: true,
  order: 6.5,
  perm: "payroll.view",
  async load(main, [kind, id]) {
    if (kind === "run") return runPage(main, Number(id));
    if (kind === "slip") return slipPage(main, Number(id));
    if (kind === "rates") return ratesPage(main);
    return runsPage(main);
  },
});

const payrollTabs = (active) => `<div class="chips"><a class="chip ${active === "runs" ? "active" : ""}" href="#/payroll">Monthly payroll</a>
  <a class="chip ${active === "rates" ? "active" : ""}" href="#/payroll/rates">Rates (EPF, SOCSO, EIS, PCB, overtime)</a></div>`;

async function runsPage(main) {
  const runs = await api("/payroll-runs");
  main.innerHTML = `<div class="page-head"><h1>Payroll</h1><span class="spacer"></span>${can("payroll.edit") ? `<button class="btn primary" id="new-run">+ Start a month</button>` : ""}</div>
    ${payrollTabs("runs")}
    ${tableHtml(
      [["link", "Month", "html"], ["st", "Status", "html"], ["staff", "Staff", "num"], ["gross", "Gross pay", "money"], ["net", "Net pay", "money"], ["employer_cost", "Total cost", "money"], ["chk", "Checks", "html"]],
      runs.map((r) => ({ ...r, link: `<a href="#/payroll/run/${r.id}">${monthName(r.period)}</a>`, st: badge(...RUN_STATUS[r.status]), chk: r.checks ? badge(`${r.checks} to look at`, "warn") : "" })),
      { empty: "No payroll yet. Start with this month." }
    )}
    <p class="muted small-print">How it works: start a month → check each payslip and add bonuses or deductions → approve and lock it. Open a payslip to print it or save it as a PDF for the staff member.
    Only approved attendance and leave are used.</p>`;
  $("#new-run")?.addEventListener("click", () => {
    const def = today().slice(0, 7);
    openDialog({
      title: "Start a payroll month",
      body: `<div class="row"><label>Month <input type="month" name="period" value="${def}" required /></label><label>Pay date <input type="date" name="pay_date" /></label></div>
        <p class="muted">Everyone employed in the month gets a payslip, worked out from their pay, approved attendance and leave.</p>`,
      submitLabel: "Start",
      onSubmit: async (f) => {
        const r = await api("/payroll-runs", { method: "POST", body: { period: f.period.value, pay_date: f.pay_date.value || undefined } });
        go(`#/payroll/run/${r.id}`);
      },
    });
  });
}

async function runPage(main, id) {
  const r = await api(`/payroll-runs/${id}`);
  const acts = [];
  if (r.status === "draft" && can("payroll.edit")) acts.push(`<button class="btn" data-act="recalc">Recalculate</button>`);
  if (r.status === "draft" && can("payroll.approve")) acts.push(`<button class="btn primary" data-act="approved">Approve</button>`);
  if (r.status === "approved" && (can("payroll.approve") || can("payroll.lock"))) acts.push(`<button class="btn ghost" data-act="draft">Back to draft</button>`);
  if (r.status === "approved" && can("payroll.lock")) acts.push(`<button class="btn primary" data-act="locked">Lock as final</button>`);
  if (r.status === "draft" && can("payroll.edit")) acts.push(`<button class="btn ghost danger" data-act="delete">Delete</button>`);
  const t = r.totals;
  const allChecks = r.payslips.flatMap((p) => p.checks.map((c) => `<li><a href="#/payroll/slip/${p.id}">${esc(p.full_name)}</a>: ${esc(c)}</li>`));
  main.innerHTML = `<div class="page-head"><a href="#/payroll" class="btn ghost small">← Payroll</a><h1>${monthName(r.period)}</h1>${badge(...RUN_STATUS[r.status])}<span class="spacer"></span>${acts.join("")}</div>
    <p class="muted">${r.pay_date ? `Pay date ${fmtDate(r.pay_date)} · ` : ""}Started by ${esc(r.created_by)}${r.approved_by ? ` · approved by ${esc(r.approved_by)}` : ""}${r.locked_by ? ` · locked by ${esc(r.locked_by)}` : ""}</p>
    <div class="summary">
      <div class="tile"><span class="value">${fmtMoney(t.gross, 0)}</span><span class="label">Gross pay</span></div>
      <div class="tile"><span class="value">${fmtMoney(t.net, 0)}</span><span class="label">Net pay to staff</span></div>
      <div class="tile"><span class="value">${fmtMoney(t.epf_ee + t.epf_er, 0)}</span><span class="label">EPF (staff + employer)</span></div>
      <div class="tile"><span class="value">${fmtMoney(t.socso_ee + t.socso_er + t.socso_24h_ee + t.eis_ee + t.eis_er, 0)}</span><span class="label">SOCSO + EIS</span></div>
      <div class="tile"><span class="value">${fmtMoney(t.pcb, 0)}</span><span class="label">PCB (tax)</span></div>
      <div class="tile"><span class="value">${fmtMoney(t.employer_cost, 0)}</span><span class="label">Total cost to you</span></div>
    </div>
    ${allChecks.length ? `<div class="checks"><strong>Please look at:</strong><ul>${allChecks.join("")}</ul></div>` : ""}
    ${tableHtml(
      [["link", "Staff", "html"], ["department", "Department"], ["gross", "Gross", "money"], ["epf_ee", "EPF", "money"], ["socso", "SOCSO+EIS", "money"], ["pcb", "PCB", "money"],
        ["other_deductions", "Other", "money"], ["net", "Net pay", "money"], ["employer_cost", "Total cost", "money"]],
      r.payslips.map((p) => ({ ...p, link: `<a href="#/payroll/slip/${p.id}">${esc(p.full_name)}</a>${p.checks.length ? " " + badge(String(p.checks.length), "warn") : ""}`,
        socso: Math.round((Number(p.socso_ee) + Number(p.socso_24h_ee) + Number(p.eis_ee)) * 100) / 100 })),
      { empty: "No one was employed in this month.", totals: { gross: t.gross, epf_ee: t.epf_ee, pcb: t.pcb, other_deductions: t.other_deductions, net: t.net, employer_cost: t.employer_cost } }
    )}
    <h2 class="section">Download</h2>
    <div class="toolbar">${[["bank", "Bank payment list"], ["epf", "EPF list"], ["socso", "SOCSO & EIS list"], ["pcb", "PCB list"], ["journal", "Accounts journal"]]
      .map(([k, l]) => `<button class="btn ghost" data-exp="${k}">${l}</button>`).join("")}</div>
    <p class="muted small-print">These are spreadsheets (CSV) to help you fill in the KWSP i-Akaun, PERKESO ASSIST and LHDN e-PCB forms and your bank's bulk payment. Check the totals in each portal before you pay.</p>`;
  $$("[data-act]").forEach((b) =>
    b.addEventListener("click", async () => {
      const a = b.dataset.act;
      try {
        if (a === "recalc") {
          await api(`/payroll-runs/${id}/recalculate`, { method: "POST" });
          toast("Recalculated with the latest attendance, leave and pay");
        } else if (a === "delete") {
          if (!(await confirmDialog("Delete payroll", `Delete the ${monthName(r.period)} draft? You can start it again.`, { okLabel: "Delete" }))) return;
          await api(`/payroll-runs/${id}`, { method: "DELETE" });
          return go("#/payroll");
        } else {
          const msg = { approved: "Approve this payroll? It is recalculated first, then can't be changed unless sent back to draft.", draft: "Send back to draft so it can be changed?",
            locked: "Lock as final? Payslips become visible to staff and the month can't be changed any more." }[a];
          if (!(await confirmDialog(label(a === "locked" ? "lock" : a === "approved" ? "approve" : "back to draft"), msg, { okLabel: "Yes" }))) return;
          await api(`/payroll-runs/${id}/status`, { method: "POST", body: { status: a } });
          toast("Done");
        }
        route();
      } catch (ex) {
        toast(ex.message, true);
      }
    })
  );
  $$("[data-exp]").forEach((b) =>
    b.addEventListener("click", async () => {
      const blob = await api(`/payroll-runs/${id}/export/${b.dataset.exp}`, { blob: true });
      downloadFile(`payroll-${r.period}-${b.dataset.exp}.csv`, blob);
    })
  );
}

/** The payslip itself; used on the payroll page and on the staff member's own page. */
function payslipHtml(s) {
  const sn = s.snapshot;
  const earn = s.lines.filter((l) => l.type !== "deduction");
  const ded = [
    ["Employee EPF", s.epf_ee], ["Employee SOCSO", s.socso_ee], ["SOCSO 24-hour protection", s.socso_24h_ee], ["Employee EIS", s.eis_ee], ["PCB (monthly tax)", s.pcb], ["Zakat", s.zakat],
    ...s.lines.filter((l) => l.type === "deduction").map((l) => [l.label, l.amount]),
  ].filter((d) => Number(d[1]));
  const row = (lbl, amt, sub) => `<tr><td>${esc(lbl)}${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</td><td class="num">${fmtMoney(amt)}</td></tr>`;
  return `<div class="payslip">
    <h2>${esc(s.company.name)}</h2>${s.company.address ? `<div class="muted">${esc(s.company.address)}</div>` : ""}
    <div class="muted">Payslip for ${monthName(s.period)}${s.pay_date ? ` · paid ${fmtDate(s.pay_date)}` : ""}</div>
    <div class="meta"><div><strong>${esc(sn.full_name)}</strong> (${esc(sn.emp_no)})</div><div>${esc(sn.job_title || "")}${sn.department ? `, ${esc(sn.department)}` : ""}</div>
      <div>IC / passport: ${esc(sn.ic_no || "—")}</div><div>EPF: ${esc(sn.epf_no || "—")} · SOCSO: ${esc(sn.socso_no || "—")} · Tax: ${esc(sn.tax_no || "—")}</div>
      <div>Bank: ${esc(sn.bank_name || "—")} ${esc(sn.bank_account ? "••••" + String(sn.bank_account).slice(-4) : "")}</div>
      ${s.company.epf_no || s.company.socso_no ? `<div>Employer EPF: ${esc(s.company.epf_no || "—")} · SOCSO: ${esc(s.company.socso_no || "—")}</div>` : ""}</div>
    <div class="cols"><div><h3>Earnings</h3><table>${earn.map((l) => row(l.label, l.amount, l.detail)).join("")}<tr><td><strong>Gross pay</strong></td><td class="num"><strong>${fmtMoney(s.gross)}</strong></td></tr></table></div>
      <div><h3>Deductions</h3><table>${ded.map((d) => row(d[0], d[1])).join("") || `<tr><td class="muted">None</td><td></td></tr>`}</table>
      <h3>Paid by the employer</h3><table>${row("Employer EPF", s.epf_er)}${row("Employer SOCSO", s.socso_er)}${row("Employer EIS", s.eis_er)}</table></div></div>
    <div class="net">Net pay ${fmtMoney(s.net)}</div>
    ${s.ytd ? `<p class="small-print">Year to date: gross ${fmtMoney(s.ytd.gross)} · EPF ${fmtMoney(s.ytd.epf_ee)} · SOCSO ${fmtMoney(s.ytd.socso_ee)} · EIS ${fmtMoney(s.ytd.eis_ee)} · PCB ${fmtMoney(s.ytd.pcb)} · net ${fmtMoney(s.ytd.net)}</p>` : ""}
    <p class="small-print">This payslip was produced by computer and needs no signature.</p></div>`;
}

async function slipPage(main, id) {
  const s = await api(`/payslips/${id}`);
  const editable = s.run_status === "draft" && can("payroll.edit");
  const manual = s.lines.filter((l) => !l.auto);
  const lineRow = (l = {}) => `<div class="row man-line"><label>Item <select name="code">${options(PAY_ITEMS, l.code || "allowance")}</select></label>
    <label>Description <input name="label" value="${esc(l.label || "")}" /></label><label>RM <input name="amount" type="number" step="0.01" value="${l.amount ?? ""}" /></label>
    <label>Note <input name="detail" value="${esc(l.detail || "")}" /></label></div>`;
  main.innerHTML = `<div class="page-head no-print"><a href="#/payroll/run/${s.run_id}" class="btn ghost small">← ${monthName(s.period)}</a><h1>${esc(s.snapshot.full_name)}</h1>
      <span class="spacer"></span><button class="btn" data-print>Print / save PDF</button></div>
    ${s.checks.length ? `<div class="checks no-print"><ul>${s.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : ""}
    ${payslipHtml(s)}
    <div class="no-print">
      <h2 class="section">How the amounts were worked out</h2>
      <ul class="calc-notes muted"><li>Age used: ${s.calc.age ?? "unknown (no date of birth)"}</li><li>EPF: ${esc(s.calc.epf)}</li><li>SOCSO: ${esc(s.calc.socso)}</li><li>EIS: ${esc(s.calc.eis)}</li><li>PCB: ${esc(s.calc.pcb)}</li>
        <li>Rates used from: ${Object.entries(s.calc.tables || {}).map(([k, v]) => `${k.toUpperCase()} ${fmtDate(v)}`).join(", ")}</li></ul>
      ${editable ? `<form id="slip-form" class="card">
        <h2 class="section">Add to this payslip</h2>
        <p class="muted">Bonuses, commission, claims to pay back, advances to recover. Basic pay, overtime, unpaid leave and fixed allowances are filled in automatically.</p>
        <div id="man-lines">${manual.concat([{}]).map(lineRow).join("")}</div>
        <button type="button" class="btn ghost small" id="add-line">+ Another item</button>
        <h2 class="section">Type in an amount yourself (optional)</h2>
        <p class="muted">Only if the official table or e-PCB gives a different figure. Leave blank to use the calculation.</p>
        <div class="row">${STAT_FIELDS.map(([k, l]) => `<label>${l} <input name="ov_${k}" type="number" step="0.01" min="0" value="${s.overrides?.[k] ?? ""}" placeholder="${fmtNum(s[k])}" /></label>`).join("")}</div>
        <p class="error" hidden></p>
        <div class="dialog-actions"><span class="spacer"></span><button class="btn primary">Save and recalculate</button></div></form>` : ""}
    </div>`;
  if (!editable) return;
  $("#add-line").addEventListener("click", () => $("#man-lines").insertAdjacentHTML("beforeend", lineRow()));
  $("#slip-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const lines = $$(".man-line", f).map((r) => ({ code: $("[name=code]", r).value, label: $("[name=label]", r).value, amount: $("[name=amount]", r).value, detail: $("[name=detail]", r).value })).filter((l) => Number(l.amount));
    const overrides = Object.fromEntries(STAT_FIELDS.map(([k]) => [k, f[`ov_${k}`].value]));
    try {
      await api(`/payslips/${id}`, { method: "PUT", body: { lines, overrides } });
      toast("Saved");
      route();
    } catch (ex) {
      showFormError(f, ex.message);
    }
  });
}

// ---------- statutory tables ----------

const RATE_INFO = {
  epf: ["EPF (KWSP)", (d) => Object.entries(d.categories).map(([k, c]) => `${label(k)}: staff ${c.employee_pct}%, employer ${c.employer_pct}%${c.employer_pct_above_5000 !== c.employer_pct ? ` (${c.employer_pct_above_5000}% above RM5,000)` : ""}`).join("; ")],
  socso: ["SOCSO (PERKESO)", (d) => `Wage ceiling RM${d.ceiling}. ${Object.entries(d.categories).map(([k, c]) => `${label(k)} category: staff ${c.employee_pct}%, employer ${c.employer_pct}%`).join("; ")}${d.lindung_24h ? `. 24-hour protection: staff ${d.lindung_24h.employee_pct}% from ${fmtDate(d.lindung_24h.from)}` : ""}`],
  eis: ["EIS", (d) => `Staff ${d.employee_pct}%, employer ${d.employer_pct}%, wage ceiling RM${d.ceiling}, ages ${d.min_age}–${d.max_age}${d.foreign_covered ? "" : ", not for foreign workers"}`],
  pcb: ["PCB / MTD (income tax)", (d) => `Tax bands: ${d.brackets.map((b) => `${b.rate}% from RM${b.from.toLocaleString()}`).join(", ")}. Reliefs: self RM${d.individual_relief}, spouse RM${d.spouse_relief}, child RM${d.child_relief}, EPF up to RM${d.epf_relief_max}`],
  overtime: ["Overtime & holidays", (d) => `Overtime ${d.normal_day}×, rest day ${d.rest_day}× (plus ${d.rest_day_within_hours} day's pay within normal hours), public holiday ${d.public_holiday}× (plus ${d.public_holiday_within_hours} days' pay); daily rate = monthly ÷ ${d.monthly_divisor_days}`],
};

async function ratesPage(main) {
  const rows = await api("/statutory-tables");
  const edit = can("statutory.edit");
  main.innerHTML = `<div class="page-head"><h1>Payroll</h1></div>${payrollTabs("rates")}
    <p class="muted">The rates the payroll uses. When the government changes a rate, add a new version with the date it starts: earlier months keep the old rates.
    These starting values were set up on ${fmtDate("2026-12-05")}; please compare them with the KWSP, PERKESO and LHDN tables before your first real payroll.</p>
    ${Object.entries(RATE_INFO).map(([kind, [title, summary]]) => {
      const versions = rows.filter((r) => r.kind === kind);
      const cur = versions.find((v) => v.in_force) || versions[0];
      return `<div class="card"><div class="page-head"><h2>${title}</h2><span class="spacer"></span>${edit ? `<button class="btn ghost small" data-new="${kind}">Add new version</button>` : ""}</div>
        ${cur ? `<p>${esc(summary(cur.data))}</p>` : `<p class="error">No table yet.</p>`}
        ${tableHtml([["effective_from", "Starts", "date"], ["now", "", "html"], ["source", "Source"], ["reviewed_on", "Checked on", "date"], ["approved_by", "Added by"], ["note", "Note"]],
          versions.map((v) => ({ ...v, now: v.in_force ? badge("In use", "ok") : v.effective_from > today() ? badge("Upcoming", "warn") : "" })))}</div>`;
    }).join("")}`;
  $$("[data-new]").forEach((b) =>
    b.addEventListener("click", () => {
      const kind = b.dataset.new;
      const cur = rows.find((r) => r.kind === kind && r.in_force) || rows.find((r) => r.kind === kind);
      openDialog({
        title: `New ${RATE_INFO[kind][0]} rates`,
        wide: true,
        body: `<div class="row"><label>Starts on <input type="date" name="effective_from" required /></label><label>Source <input name="source" placeholder="e.g. KWSP circular, Gazette, LHDN spec" /></label></div>
          <label>Rates (edit the numbers, keep the punctuation) <textarea name="data" rows="16" style="font-family:monospace">${esc(JSON.stringify(cur?.data || {}, null, 2))}</textarea></label>
          <label>Note <input name="note" /></label>`,
        onSubmit: async (f) => {
          await api("/statutory-tables", { method: "POST", body: { kind, effective_from: f.effective_from.value, source: f.source.value, note: f.note.value, data: f.data.value } });
          toast("New rates saved");
          route();
        },
      });
    })
  );
}
