"use strict";
// Supplier directory.

registerView("suppliers", {
  title: "Suppliers",
  icon: "🚚",
  nav: true,
  order: 5,
  perm: "suppliers.view",
  async load(main, [id]) {
    if (id) return loadSupplier(main, Number(id));
    const list = await api("/suppliers");
    main.innerHTML = `<div class="page-head"><h1>Suppliers</h1><span class="spacer"></span>
      ${can("suppliers.edit") ? `<button class="btn primary" id="add-sup">+ Add supplier</button>` : ""}</div>
      <div class="toolbar"><input type="search" id="sup-q" placeholder="Search suppliers…" /></div><div id="sup-table"></div>`;
    const render = (q = "") => {
      const rows = list.filter((s) => `${s.name} ${s.contact_person || ""} ${s.phone || ""}`.toLowerCase().includes(q.toLowerCase()));
      $("#sup-table").innerHTML = tableHtml(
        [["name_html", "Supplier", "html"], ["contact", "Contact"], ["payment_terms_days", "Terms (days)", "num"], ["item_count", "Items", "num"],
          ...(can("payments.view") ? [["total_spend", "Total spend", "money"], ["balance", "Owed", "money"]] : [])],
        rows.map((s) => ({
          ...s,
          name_html: `<a href="#/suppliers/${s.id}">${esc(s.name)}</a>${s.active ? "" : " " + badge("Inactive")}`,
          contact: [s.contact_person, s.phone].filter(Boolean).join(" · "),
        })),
        { empty: "No suppliers yet." }
      );
    };
    render();
    $("#sup-q").addEventListener("input", (e) => render(e.target.value));
    $("#add-sup")?.addEventListener("click", () => supplierDialog());
  },
});

async function loadSupplier(main, id) {
  const [s, invoices, score, pos] = await Promise.all([
    api(`/suppliers/${id}`),
    can("invoices.view") ? api(`/invoices?supplier_id=${id}`) : [],
    api(`/suppliers/${id}/scorecard`).catch(() => null),
    can("purchasing.view") ? api(`/purchase-orders?supplier_id=${id}`) : [],
  ]);
  main.innerHTML = `<div class="page-head"><a href="#/suppliers" class="btn ghost small">← Suppliers</a><h1>${esc(s.name)}</h1>
      ${s.active ? "" : badge("Inactive")}<span class="spacer"></span>
      ${can("suppliers.edit") ? `<button class="btn" id="edit-sup">Edit</button>` : ""}</div>
    ${score?.score != null ? `<div class="summary">
      <div class="tile ${score.score < 60 ? "bad" : score.score < 80 ? "warn" : ""}"><span class="value">${score.score}</span><span class="label">Supplier score /100 (${score.orders} orders)</span></div>
      <div class="tile"><span class="value">${score.on_time_pct ?? "—"}%</span><span class="label">On time</span></div>
      <div class="tile"><span class="value">${score.complete_pct ?? "—"}%</span><span class="label">Complete deliveries</span></div>
      <div class="tile"><span class="value">${score.rejected_pct ?? 0}%</span><span class="label">Rejected / damaged</span></div>
      <div class="tile"><span class="value">${score.price_change_pct ?? 0}%</span><span class="label">Price vs order</span></div></div>` : ""}
    <div class="grid2">
      <div class="card"><dl class="facts">
        ${[["Contact", s.contact_person], ["Phone", s.phone], ["Email", s.email], ["Address", s.address], ["Company reg no", s.reg_no], ["SST / TIN", s.tax_no],
          ["Payment terms", `${s.payment_terms_days} days`], ["Delivery days", s.delivery_days], ["Minimum order", s.min_order != null ? fmtMoney(s.min_order) : ""],
          ...(s.bank_details !== undefined ? [["Bank details", s.bank_details]] : []), ["Notes", s.notes]]
          .filter(([, v]) => v)
          .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
          .join("")}
      </dl></div>
      <div class="card"><h3>Recent prices</h3>${tableHtml(
        [["invoice_date", "Date", "date"], ["item", "Item"], ["qty", "Qty", "num"], ["unit_price", "Unit price", "money4"]],
        s.recent_prices.map((p) => ({ ...p, item: p.item_name || p.description })),
        { empty: "No posted invoices yet." }
      )}</div>
    </div>
    ${pos.length ? `<h2 class="section">Purchase orders</h2>${tableHtml(
      [["link", "Order", "html"], ["order_date", "Ordered", "date"], ["st", "Status", "html"], ["total", "Total", "money"]],
      pos.map((p) => ({ ...p, link: `<a href="#/purchasing/po/${p.id}">${esc(p.po_no)}</a>`, st: poBadge(p) }))
    )}` : ""}
    ${can("invoices.view") ? `<h2 class="section">Invoices</h2>${tableHtml(
      [["link", "Invoice", "html"], ["invoice_date", "Date", "date"], ["status", "Status", null, invoiceStatusText], ["total", "Total", "money"], ...(can("payments.view") ? [["balance", "Balance", "money"]] : [])],
      invoices.map((v) => ({ ...v, link: `<a href="#/invoices/${v.id}">${esc(v.invoice_no || "#" + v.id)}</a>` })),
      { empty: "No invoices yet." }
    )}` : ""}`;
  $("#edit-sup")?.addEventListener("click", () => supplierDialog(s));
}

function supplierDialog(s = null) {
  const v = s || { payment_terms_days: 30, active: true };
  openDialog({
    title: s ? "Edit supplier" : "Add supplier",
    wide: true,
    body: `<div class="row"><label>Name <input name="name" required value="${esc(v.name || "")}" /></label>
        <label>Contact person <input name="contact_person" value="${esc(v.contact_person || "")}" /></label></div>
      <div class="row3"><label>Phone <input name="phone" type="tel" value="${esc(v.phone || "")}" /></label>
        <label>Email <input name="email" type="email" value="${esc(v.email || "")}" /></label>
        <label>Payment terms (days) <input name="payment_terms_days" type="number" min="0" value="${v.payment_terms_days}" /></label></div>
      <label>Address <input name="address" value="${esc(v.address || "")}" /></label>
      <div class="row3"><label>Company reg no <input name="reg_no" value="${esc(v.reg_no || "")}" /></label>
        <label>SST no / TIN <input name="tax_no" value="${esc(v.tax_no || "")}" /></label>
        <label>Delivery days <input name="delivery_days" value="${esc(v.delivery_days || "")}" placeholder="e.g. Mon, Thu" /></label></div>
      <div class="row"><label>Minimum order (RM) <input name="min_order" type="number" min="0" step="0.01" value="${v.min_order ?? ""}" /></label>
        ${can("suppliers.bank") ? `<label>Bank details (owner only) <input name="bank_details" value="${esc(v.bank_details || "")}" /></label>` : "<span></span>"}</div>
      <label>Notes (contracts, certificates, price agreements) <textarea name="notes" rows="2">${esc(v.notes || "")}</textarea></label>
      ${s ? `<label class="check"><input type="checkbox" name="active" ${v.active ? "checked" : ""} /> Active supplier</label>` : ""}`,
    onSubmit: async (form) => {
      const body = Object.fromEntries(new FormData(form));
      if (s) body.active = form.active.checked;
      const saved = await api(s ? `/suppliers/${s.id}` : "/suppliers", { method: s ? "PUT" : "POST", body });
      toast("Supplier saved");
      go(`#/suppliers/${saved.id}`);
    },
  });
}
