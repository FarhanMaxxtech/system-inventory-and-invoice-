"use strict";
// Owner / manager dashboard.

registerView("dashboard", {
  title: "Dashboard",
  icon: "🏠",
  nav: true,
  order: 1,
  perm: "dashboard.view",
  async load(main) {
    const d = await api("/dashboard");
    const money = can("reports.finance"); // bills, expenses and what is owed
    const tile = (value, labelText, href, cls = "") =>
      `<a class="tile ${cls}" ${href ? `href="${href}"` : ""}><span class="value">${esc(value)}</span><span class="label">${esc(labelText)}</span></a>`;
    const bars = (rows, key, labelKey) => {
      const max = Math.max(...rows.map((r) => Math.abs(r[key])), 1);
      return rows.length
        ? `<div class="bars">${rows.map((r) => `<div class="bar-row"><span class="bar-label">${esc(r[labelKey])}</span><span class="bar-track"><span class="bar-fill" style="width:${(Math.abs(r[key]) / max) * 100}%"></span></span><span class="bar-value">${fmtMoney(r[key], 0)}</span></div>`).join("")}</div>`
        : `<p class="muted">Nothing yet this month.</p>`;
    };
    // Only flagged tiles (warn/bad) are shown, so the page lists just what needs doing.
    const attention = (html) => {
      const wrap = document.createElement("div");
      wrap.innerHTML = html;
      const flagged = [...wrap.querySelectorAll(".tile.warn, .tile.bad")];
      return flagged.length
        ? `<div class="summary">${flagged.map((t) => t.outerHTML).join("")}</div>`
        : `<div class="all-clear">✓ All clear. Nothing needs your attention right now.</div>`;
    };
    const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString(undefined, { month: "short", year: "2-digit" });
    main.innerHTML = `<div class="page-head"><h1>Dashboard</h1><span class="spacer"></span><span class="muted">${new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}</span></div>
      <h2 class="section">Needs attention</h2>
      ${attention(`
        ${tile(d.to_review, "Invoices to review", "#/invoices", d.to_review ? "warn" : "")}
        ${tile(d.to_approve, "Invoices to approve", "#/invoices", d.to_approve ? "warn" : "")}
        ${!money ? "" : tile(fmtMoney(d.overdue_total, 0), `Overdue bills (${d.overdue_count})`, "#/reports/payables_ageing", d.overdue_count ? "bad" : "")}
        ${!money ? "" : tile(fmtMoney(d.due_7d, 0), "Due in next 7 days", "#/reports/payables_ageing")}
        ${tile(d.out_of_stock, "Out of stock", "#/stock", d.out_of_stock ? "bad" : "")}
        ${tile(d.low_stock, "Low stock", "#/reports/low_stock", d.low_stock ? "warn" : "")}
        ${tile(d.counts_to_approve, "Stock counts to approve", "#/counts", d.counts_to_approve ? "warn" : "")}
        ${tile(d.pos_to_approve, "Purchase orders to approve", "#/purchasing/orders", d.pos_to_approve ? "warn" : "")}
        ${tile(d.deliveries_to_approve, "Deliveries to approve", "#/purchasing/deliveries", d.deliveries_to_approve ? "warn" : "")}
        ${tile(d.pos_late, `Late deliveries (${d.pos_open} open orders)`, "#/reports/open_orders", d.pos_late ? "bad" : "")}
        ${tile(d.leave_to_approve, "Leave to approve", "#/staff/leave", d.leave_to_approve ? "warn" : "")}
        ${tile(d.attendance_to_approve, "Attendance to approve", "#/staff/attendance", d.attendance_to_approve ? "warn" : "")}
        ${tile(`${d.checklists_done}/${d.checklists_due}`, "Today's checklists done", "#/ops/today", d.checklists_done < d.checklists_due ? "warn" : "")}
        ${tile(d.temp_alerts, "Temperature problems (7 days)", "#/ops/temps", d.temp_alerts ? "bad" : "")}
        ${tile(d.service_due, `Equipment service due (${d.broken} broken)`, "#/ops/equipment", d.broken ? "bad" : d.service_due ? "warn" : "")}
        ${tile(d.open_incidents, "Open incidents", "#/ops/incidents", d.open_incidents ? "warn" : "")}
        ${tile(d.open_complaints, "Open customer complaints", "#/customers/feedback", d.open_complaints ? "bad" : "")}
        ${d.cash_accounts ? tile(fmtMoney(d.cash_on_hand, 0), `Cash on hand (limit ${fmtMoney(d.cash_hold_limit, 0)})`, "#/cash", d.cash_over_limit ? "bad" : "") : ""}
        ${tile(d.bankins_no_proof, "Bank-ins without proof", "#/cash", d.bankins_no_proof ? "bad" : "")}
        ${tile(d.missing_clockouts, "Missing clock-outs", "#/staff/attendance", d.missing_clockouts ? "warn" : "")}`)}
      <h2 class="section">This month</h2>
      <div class="summary">
        ${!money ? "" : tile(fmtMoney(d.expenses_mtd, 0), "Expenses posted", "#/reports/expenses_by_category")}
        ${tile(fmtMoney(d.wastage_mtd, 0), `Wastage (${d.wastage_entries} entries)`, "#/reports/wastage", d.wastage_mtd > 0 ? "warn" : "")}
        ${!money ? "" : tile(fmtMoney(d.unpaid_total, 0), `Unpaid supplier bills (${d.unpaid_count})`, "#/reports/payables_ageing")}
        ${tile(fmtMoney(d.stock_value, 0), "Stock value now", "#/reports/stock_on_hand")}
        ${tile(fmtMoney(d.near_expiry_value, 0), `Expiring within ${d.expiry_warning_days} days (${d.near_expiry_items} items)`, "#/reports/expiry", d.near_expiry_items ? "warn" : "")}
      </div>
      ${d.items_without_cost ? `<p class="note">${d.items_without_cost} items have no cost yet, so stock value is incomplete. Costs fill in automatically when invoices are posted, or add them on the Stock page.</p>` : ""}
      <div class="grid2">
        ${money ? `<div class="card"><h3>Expenses by category (this month)</h3>${bars(d.expenses_by_category, "total", "category")}</div>` : ""}
        <div class="card"><h3>Most wasted (this month)</h3>${bars(d.top_waste.map((w) => ({ ...w, value: w.value || 0 })), "value", "item_name")}</div>
      </div>
      <div class="card section"><h3>Last 6 months</h3>
        <table><thead><tr><th>Month</th>${money ? `<th class="num">Expenses</th>` : ""}<th class="num">Wastage</th></tr></thead>
        <tbody>${d.monthly.map((m) => `<tr><td>${monthName(m.month)}</td>${money ? `<td class="num">${fmtMoney(m.expenses, 0)}</td>` : ""}<td class="num">${fmtMoney(m.wastage, 0)}</td></tr>`).join("")}</tbody></table>
      </div>`;
  },
});
