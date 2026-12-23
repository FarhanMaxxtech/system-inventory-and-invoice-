"use strict";
// Users & roles, audit log and settings.

const ROLE_HELP = {
  admin: "Everything.",
  manager: "Everything except finance and payments: no payroll or salaries, supplier or shop payments, expense reports or audit log. Cash flow is included. Can add and change supervisor and staff logins only.",
  supervisor: "Stock and stock counts, uploading invoices, cash flow, daily checklists, the schedule, and their own leave.",
  staff: "The schedule, asking for leave, and their own leave balance.",
};

registerView("users", {
  title: "Users",
  icon: "👥",
  nav: true,
  order: 8,
  perm: "users.manage",
  async load(main) {
    const [users, roles] = await Promise.all([api("/users"), api("/meta/roles")]);
    // A manager only gets supervisor and staff logins; the server checks this too.
    const mayManage = (role) => state.user.role === "admin" || ["supervisor", "staff"].includes(role);
    main.innerHTML = `<div class="page-head"><h1>Users</h1><span class="spacer"></span><button class="btn primary" id="add-user">+ Add user</button></div>
      ${tableHtml(
        [["name_html", "User", "html"], ["role_txt", "Role"], ["status", "Status", "html"], ["last_login_at", "Last login", "datetime"], ["act", "", "html"]],
        users.map((u) => ({
          ...u,
          name_html: `<strong>${esc(u.username)}</strong>${u.full_name ? `<div class="sub">${esc(u.full_name)}</div>` : ""}`,
          role_txt: roles[u.role] || u.role,
          status: u.active ? badge("Active", "ok") : badge("Switched off"),
          act: u.id === state.user.id ? '<span class="muted">you</span>' : !mayManage(u.role) ? "" : `<button class="btn small" data-edit="${u.id}">Edit</button>`,
        }))
      )}
      <div class="card section"><h3>What each role can do</h3><dl class="facts">${Object.entries(roles).map(([k, v]) => `<dt>${esc(v)}</dt><dd>${esc(ROLE_HELP[k] || "")}</dd>`).join("")}</dl></div>`;
    const roleOpts = (sel) => options(Object.entries(roles).filter(([k]) => mayManage(k)), sel);
    $("#add-user").addEventListener("click", () =>
      openDialog({
        title: "Add user",
        body: `<div class="row"><label>Username <input name="username" required autocapitalize="none" /></label><label>Full name <input name="full_name" /></label></div>
          <div class="row"><label>Password (8+ characters) <input name="password" type="password" minlength="8" required autocomplete="new-password" /></label>
          <label>Role <select name="role">${roleOpts("staff")}</select></label></div>`,
        onSubmit: async (f) => {
          await api("/users", { method: "POST", body: Object.fromEntries(new FormData(f)) });
          toast("User added");
          route();
        },
      })
    );
    $$("[data-edit]", main).forEach((b) =>
      b.addEventListener("click", () => {
        const u = users.find((x) => x.id === Number(b.dataset.edit));
        openDialog({
          title: `Edit ${u.username}`,
          body: `<label>Full name <input name="full_name" value="${esc(u.full_name || "")}" /></label>
            <label>Role <select name="role">${roleOpts(u.role)}</select></label>
            <label>New password (leave blank to keep) <input name="password" type="password" minlength="8" autocomplete="new-password" /></label>
            <label class="check"><input type="checkbox" name="active" ${u.active ? "checked" : ""} /> Account active (untick to stop this person logging in)</label>`,
          actions: [{
            label: "Delete user", cls: "ghost danger",
            onClick: async () => {
              if (!(await confirmDialog("Delete user", `Delete ${u.username}? Switching the account off is usually better: it keeps their name on history.`, { okLabel: "Delete" }))) return false;
              await api(`/users/${u.id}`, { method: "DELETE" });
              route();
            },
          }],
          onSubmit: async (f) => {
            await api(`/users/${u.id}`, { method: "PUT", body: { full_name: f.full_name.value, role: f.role.value, active: f.active.checked, password: f.password.value || undefined } });
            toast("Saved");
            route();
          },
        });
      })
    );
  },
});

function auditTable(rows) {
  const describe = (r) => {
    if (!r.details) return "";
    const d = r.details;
    if (d.changes) return Object.entries(d.changes).map(([k, v]) => (typeof v === "object" && v ? `${k}: ${v.from ?? "—"} → ${v.to ?? "—"}` : `${k}: ${v}`)).join("; ");
    return Object.entries(d).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ");
  };
  return tableHtml(
    [["at", "When", "datetime"], ["username", "Who"], ["action", "Action"], ["what", "Record"], ["desc", "Details"]],
    rows.map((r) => ({ ...r, what: r.entity ? `${r.entity}${r.entity_id ? " #" + r.entity_id : ""}` : "", desc: describe(r) })),
    { empty: "No history yet." }
  );
}

registerView("audit", {
  title: "Audit log",
  icon: "🛡️",
  nav: true,
  order: 9,
  perm: "audit.view",
  async load(main) {
    main.innerHTML = `<div class="page-head"><h1>Audit log</h1></div>
      <p class="muted">Who did what and when: logins, approvals, edits, payments, exports and settings changes. This list can't be edited.</p>
      <div class="toolbar"><input id="a-user" placeholder="Filter by username" /><select id="a-entity">${options([["", "All records"], ["item", "Items"], ["invoice", "Invoices"], ["stock_count", "Stock counts"], ["supplier", "Suppliers"], ["user", "Users"], ["setting", "Settings"]])}</select></div>
      <div id="a-table"></div>`;
    const load = async () => {
      const qs = new URLSearchParams({ limit: 500, ...($("#a-user").value ? { username: $("#a-user").value } : {}), ...($("#a-entity").value ? { entity: $("#a-entity").value } : {}) });
      $("#a-table").innerHTML = auditTable(await api(`/audit?${qs}`));
    };
    $("#a-user").addEventListener("change", load);
    $("#a-entity").addEventListener("change", load);
    await load();
  },
});

// Settings: one section at a time, plain-language labels with a short hint under each.
const SETTINGS_SECTIONS = [
  ["general", "Business"],
  ["stock", "Stock & buying"],
  ["staff", "Staff & payroll"],
  ["eotm", "Employee of the Month"],
  ["customers", "Customer loyalty"],
  ["cash", "Cash flow"],
  ["lists", "Lists"],
];
const settingsTab = { tab: "general" };

function listEditor(name, values, placeholder) {
  const row = (v) => `<div class="list-row"><input value="${esc(v)}" placeholder="${esc(placeholder)}" /><button type="button" class="btn ghost small" data-remove title="Remove">✕</button></div>`;
  return `<div class="list-edit" data-list="${name}" data-placeholder="${esc(placeholder)}">
    <div class="list-rows">${values.map(row).join("")}</div>
    <button type="button" class="btn small" data-add>+ Add</button></div>`;
}
function tierEditor(tiers) {
  const row = (t) => `<div class="list-row tier-row"><input class="t-name" value="${esc(t.name)}" placeholder="Tier name, e.g. Gold" />
    <input class="t-min" type="number" min="0" step="1" value="${esc(t.min)}" placeholder="Points" /><span class="muted">points</span>
    <button type="button" class="btn ghost small" data-remove title="Remove">✕</button></div>`;
  return `<div class="list-edit" data-list="loyalty_tiers"><div class="tier-head muted"><span>Tier name</span><span>Points earned in total</span></div>
    <div class="list-rows">${tiers.map(row).join("")}</div>
    <button type="button" class="btn small" data-add-tier>+ Add tier</button></div>`;
}
const setField = (labelText, input, hint) => `<label class="field"><span class="field-label">${labelText}</span>${input}${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
const numIn = (name, value, { min = 0, step = 1, max, prefix, suffix } = {}) =>
  `<span class="affix">${prefix ? `<span class="pre">${prefix}</span>` : ""}<input name="${name}" type="number" min="${min}" ${max ? `max="${max}"` : ""} step="${step}" value="${esc(value)}" />${suffix ? `<span class="suf">${suffix}</span>` : ""}</span>`;
const textIn = (name, value, placeholder = "") => `<input name="${name}" value="${esc(value || "")}" placeholder="${esc(placeholder)}" />`;

registerView("settings", {
  title: "Settings",
  icon: "⚙️",
  nav: true,
  order: 10,
  perm: "settings.edit",
  async load(main, [tab]) {
    if (tab && SETTINGS_SECTIONS.some(([k]) => k === tab)) settingsTab.tab = tab;
    const s = await api("/settings");
    // Pay rules and cash flow settings are the owner's.
    const sections = SETTINGS_SECTIONS.filter(([k]) => can("settings.finance") || !["staff", "cash"].includes(k));
    if (!sections.some(([k]) => k === settingsTab.tab)) settingsTab.tab = "general";
    const w = s.eotm_weights || {};
    const section = (key, title, intro, body) =>
      !sections.some(([k]) => k === key) ? "" : `<section class="card settings-section" data-section="${key}" ${settingsTab.tab === key ? "" : "hidden"}>
        <h2>${title}</h2>${intro ? `<p class="muted intro">${intro}</p>` : ""}<div class="fields">${body}</div></section>`;
    main.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
      <div class="chips" id="set-tabs">${sections.map(([k, l]) => `<button type="button" class="chip ${settingsTab.tab === k ? "active" : ""}" data-tab="${k}">${l}</button>`).join("")}</div>
      <form id="set-form" class="settings-form">
        ${section("general", "Business details", "Shown on the login screen, payslips and printed documents.", `
          ${setField("Business name", textIn("company_name", s.company_name, "Cheevit Cheeva"))}
          ${setField("Company name", textIn("legal_name", s.legal_name ?? "Forsee Joy Sdn Bhd", "e.g. Forsee Joy Sdn Bhd"), "Shown under the business name. Leave empty to hide it.")}
          ${setField("Business address", textIn("company_address", s.company_address, "Street, city, postcode"), "Printed on payslips.")}`)}
        ${section("stock", "Stock & buying", "When the app should warn you or ask a manager to approve.", `
          ${setField("Stock count difference to flag", numIn("count_variance_value_limit", s.count_variance_value_limit ?? 50, { prefix: "RM" }), "A count line that is off by more than this is highlighted for the manager.")}
          ${setField("Invoice price change to flag", numIn("invoice_price_variance_pct", s.invoice_price_variance_pct ?? 10, { suffix: "%" }), "Warn when a supplier charges more (or less) than last time by this much.")}
          ${setField("Purchase orders that need a manager", numIn("po_approval_limit", s.po_approval_limit ?? 500, { prefix: "RM" }), "Orders above this amount wait for a manager before they can be sent.")}
          ${setField("Delivery price change that needs approval", numIn("grn_price_variance_pct", s.grn_price_variance_pct ?? 10, { suffix: "%" }), "A delivery priced differently from the order by this much waits for a manager.")}`)}
        ${section("staff", "Staff & payroll", "Employer numbers and the rules used for attendance and pay.", `
          <h3>Employer numbers</h3>
          <div class="row">
            ${setField("EPF (KWSP) no", textIn("employer_epf_no", s.employer_epf_no))}
            ${setField("SOCSO (PERKESO) no", textIn("employer_socso_no", s.employer_socso_no))}
            ${setField("Tax no (E number)", textIn("employer_tax_no", s.employer_tax_no))}
          </div>
          <h3>Pay rules</h3>
          <div class="row">
            ${setField("Minimum wage per month", numIn("min_wage_monthly", s.min_wage_monthly ?? 1700, { step: 0.01, prefix: "RM" }))}
            ${setField("Minimum wage per hour", numIn("min_wage_hourly", s.min_wage_hourly ?? 8.72, { step: 0.01, prefix: "RM" }))}
          </div>
          <div class="row">
            ${setField("Overtime limit per month", numIn("max_ot_hours_month", s.max_ot_hours_month ?? 104, { suffix: "hours" }), "You are warned when someone goes over this.")}
            ${setField("Grace time before late", numIn("late_grace_mins", s.late_grace_mins ?? 5, { suffix: "minutes" }), "Clocking in within this time still counts as on time.")}
          </div>`)}
        ${section("eotm", "Employee of the Month", "How much each area counts in the score. Use any numbers: a bigger number counts more, and they don't need to add up to 100.", `
          <div class="row">${[["attendance", "Attendance"], ["service", "Customer service"], ["teamwork", "Teamwork"], ["quality", "Quality & SOP"], ["productivity", "Productivity"], ["initiative", "Initiative"], ["manager", "Manager review"]]
            .map(([k, l]) => setField(l, numIn(`w_${k}`, w[k] ?? 0))).join("")}</div>
          ${setField("New starters can win after", numIn("eotm_min_service_days", s.eotm_min_service_days ?? 30, { suffix: "days" }))}`)}
        ${section("customers", "Customer loyalty", "How members earn points, and the tiers they move up through.", `
          <div class="row">
            ${setField("Points per RM1 spent", numIn("loyalty_points_per_rm", s.loyalty_points_per_rm ?? 1, { step: 0.1, suffix: "points" }))}
            ${setField("Referral bonus", numIn("loyalty_referral_bonus", s.loyalty_referral_bonus ?? 50, { suffix: "points" }), "Given to both the new member and the friend who referred them.")}
            ${setField("Birthday bonus", numIn("loyalty_birthday_bonus", s.loyalty_birthday_bonus ?? 100, { suffix: "points" }))}
          </div>
          <h3>Tiers</h3>
          <p class="hint">A member reaches a tier once they have earned this many points in total.</p>
          ${tierEditor(s.loyalty_tiers || [])}`)}
        ${section("cash", "Cash flow", "When to warn about cash, and the choices for money in and money out.", `
          ${setField("Most cash to keep on hand", numIn("cash_hold_limit", s.cash_hold_limit ?? 2000, { prefix: "RM" }), "Cash above this (in all cash accounts together) is flagged so it gets banked in. 0 turns the warning off.")}
          ${setField("Bank in round amounts of", numIn("cash_bankin_step", s.cash_bankin_step ?? 10, { prefix: "RM", step: 1, min: 1 }), "Bank-ins are suggested in steps of this amount (e.g. 100, 110, 120). Whatever is left over stays in the drawer for the next bank-in. The float is set on each cash account.")}
          <div class="grid2">
            <div><h3>Money in from</h3>${listEditor("cash_in_categories", s.cash_in_categories || [], "e.g. Cash sales")}</div>
            <div><h3>Money out for</h3>${listEditor("cash_out_categories", s.cash_out_categories || [], "e.g. Gas")}</div>
          </div>`)}
        ${section("lists", "Lists", "The choices shown in drop-down menus around the app.", `
          <div class="grid2">
            <div><h3>Expense categories</h3><p class="hint">Used when entering invoices and expenses.</p>${listEditor("expense_categories", s.expense_categories || [], "e.g. Utilities")}</div>
            <div><h3>Departments</h3><p class="hint">Who stock is issued to.</p>${listEditor("departments", s.departments || [], "e.g. Kitchen")}</div>
          </div>`)}
        <div class="save-bar"><p class="error" hidden></p><span class="spacer"></span><button class="btn primary">Save settings</button></div>
      </form>`;

    $$("#set-tabs .chip").forEach((b) =>
      b.addEventListener("click", () => {
        settingsTab.tab = b.dataset.tab;
        $$("#set-tabs .chip").forEach((x) => x.classList.toggle("active", x === b));
        $$(".settings-section", main).forEach((sec) => (sec.hidden = sec.dataset.section !== settingsTab.tab));
      })
    );
    const form = $("#set-form");
    form.addEventListener("click", (e) => {
      const rm = e.target.closest("[data-remove]");
      if (rm) return rm.closest(".list-row").remove();
      const add = e.target.closest("[data-add]");
      if (add) {
        const box = add.closest(".list-edit");
        box.querySelector(".list-rows").insertAdjacentHTML("beforeend", `<div class="list-row"><input placeholder="${esc(box.dataset.placeholder)}" /><button type="button" class="btn ghost small" data-remove title="Remove">✕</button></div>`);
        return box.querySelector(".list-row:last-child input").focus();
      }
      const addTier = e.target.closest("[data-add-tier]");
      if (addTier) {
        addTier.closest(".list-edit").querySelector(".list-rows").insertAdjacentHTML("beforeend", tierEditor([{ name: "", min: "" }]).match(/<div class="list-row[\s\S]*?<\/button><\/div>/)[0]);
      }
    });
    const listValues = (name) => $$(`[data-list="${name}"] .list-rows input`, form).map((i) => i.value.trim()).filter(Boolean);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        state.settings = await api("/settings", {
          method: "PUT",
          body: {
            company_name: f.company_name.value,
            legal_name: f.legal_name.value,
            count_variance_value_limit: f.count_variance_value_limit.value,
            invoice_price_variance_pct: f.invoice_price_variance_pct.value,
            po_approval_limit: f.po_approval_limit.value,
            grn_price_variance_pct: f.grn_price_variance_pct.value,
            company_address: f.company_address.value,
            employer_epf_no: f.employer_epf_no?.value,
            employer_socso_no: f.employer_socso_no?.value,
            employer_tax_no: f.employer_tax_no?.value,
            min_wage_monthly: f.min_wage_monthly?.value,
            min_wage_hourly: f.min_wage_hourly?.value,
            max_ot_hours_month: f.max_ot_hours_month?.value,
            late_grace_mins: f.late_grace_mins?.value,
            expense_categories: listValues("expense_categories"),
            departments: listValues("departments"),
            cash_hold_limit: f.cash_hold_limit?.value,
            cash_bankin_step: f.cash_bankin_step?.value,
            cash_in_categories: listValues("cash_in_categories"),
            cash_out_categories: listValues("cash_out_categories"),
            eotm_weights: Object.fromEntries(["attendance", "service", "teamwork", "quality", "productivity", "initiative", "manager"].map((k) => [k, f[`w_${k}`].value])),
            eotm_min_service_days: f.eotm_min_service_days.value,
            loyalty_points_per_rm: f.loyalty_points_per_rm.value,
            loyalty_referral_bonus: f.loyalty_referral_bonus.value,
            loyalty_birthday_bonus: f.loyalty_birthday_bonus.value,
            loyalty_tiers: $$(".tier-row", f)
              .map((r) => ({ name: $(".t-name", r).value.trim(), min: Number($(".t-min", r).value) || 0 }))
              .filter((t) => t.name),
          },
        });
        state.meta.categories = state.settings.expense_categories;
        state.meta.departments = state.settings.departments;
        setBrand(state.settings);
        showFormError(f, "");
        toast("Settings saved");
      } catch (ex) {
        showFormError(f, ex.message);
      }
    });
  },
});
