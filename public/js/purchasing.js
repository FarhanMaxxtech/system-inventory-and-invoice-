"use strict";
// Purchasing: reorder suggestions, purchase orders and deliveries (goods received notes).

const PO_STATUS = {
  draft: ["Draft", ""], submitted: ["Awaiting approval", "warn"], approved: ["Approved", "ok"], sent: ["Sent to supplier", "ok"],
  partial: ["Part received", "warn"], completed: ["Completed", "ok"], cancelled: ["Cancelled", ""],
};
const GRN_STATUS = { pending_approval: ["Awaiting approval", "warn"], posted: ["Posted to stock", "ok"], rejected: ["Rejected", "bad"] };
const poBadge = (p) => badge(...PO_STATUS[p.status]) + (p.overdue ? " " + badge("Late", "bad") : "");
const purchasingTab = { tab: "reorder" };

registerView("purchasing", {
  title: "Purchasing",
  icon: "🛒",
  nav: true,
  order: 4.5,
  perm: "purchasing.view",
  async load(main, [kind, id]) {
    if (kind === "po" && id === "new") return poEditor(main, null);
    if (kind === "po") return poDetail(main, Number(id));
    if (kind === "grn") return grnDetail(main, Number(id));
    if (kind === "receive") return receiveForm(main, id ? Number(id) : null);
    if (["reorder", "orders", "deliveries"].includes(kind)) purchasingTab.tab = kind;
    return purchasingHome(main);
  },
});

async function purchasingHome(main) {
  const tabs = [["reorder", "Reorder suggestions"], ["orders", "Purchase orders"], ["deliveries", "Deliveries"]];
  main.innerHTML = `<div class="page-head"><h1>Purchasing</h1><span class="spacer"></span>
      ${can("receiving.edit") ? `<a class="btn" href="#/purchasing/receive">Receive delivery without a PO</a>` : ""}
      ${can("purchasing.edit") ? `<a class="btn primary" href="#/purchasing/po/new">+ New purchase order</a>` : ""}</div>
    <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${purchasingTab.tab === k ? "active" : ""}" href="#/purchasing/${k}">${l}</a>`).join("")}</div>
    <div id="p-body"><p class="muted">Loading…</p></div>`;
  const body = $("#p-body");
  if (purchasingTab.tab === "reorder") return reorderTab(body);
  if (purchasingTab.tab === "orders") {
    const list = await api("/purchase-orders");
    body.innerHTML = tableHtml(
      [["link", "Order", "html"], ["supplier_name", "Supplier"], ["order_date", "Ordered", "date"], ["expected_date", "Expected", "date"], ["st", "Status", "html"],
        ["recv", "Received"], ["total", "Total", "money"]],
      list.map((p) => ({ ...p, link: `<a href="#/purchasing/po/${p.id}">${esc(p.po_no)}</a>`, st: poBadge(p), recv: p.received_pct == null ? "" : `${p.received_pct}%` })),
      { empty: "No purchase orders yet." }
    );
    return;
  }
  const list = await api("/goods-receipts");
  body.innerHTML = tableHtml(
    [["link", "Delivery", "html"], ["received_date", "Date", "date"], ["supplier_name", "Supplier"], ["po_no", "PO"], ["delivery_ref", "DO / ref"], ["st", "Status", "html"],
      ["rejected", "Rejected qty", "num"], ["total", "Value", "money"], ["received_by", "Received by"]],
    list.map((g) => ({ ...g, link: `<a href="#/purchasing/grn/${g.id}">${esc(g.grn_no)}</a>`, st: badge(...GRN_STATUS[g.status]), rejected: g.rejected || null })),
    { empty: "No deliveries recorded yet." }
  );
}

async function reorderTab(body) {
  const rows = await api("/reorder");
  if (!rows.length) {
    body.innerHTML = `<div class="card"><p>Nothing needs ordering right now. Items appear here when they reach their low-stock level or will run out before the next delivery. Anything already on order is taken into account.</p></div>`;
    return;
  }
  const editable = can("purchasing.edit");
  body.innerHTML = `<p class="muted">Based on low-stock levels, the last 30 days of use, supplier lead times and what is already on order. Change the quantities, untick what you don't want, then create the orders: one draft per supplier.</p>
    <div class="table-wrap"><table>
      <thead><tr>${editable ? "<th></th>" : ""}<th>Item</th><th class="num">In stock</th><th class="num">Daily use</th><th class="num">Days left</th><th class="num">On order</th><th>Supplier</th><th class="num">Order qty</th></tr></thead>
      <tbody>${rows
        .map(
          (r) => `<tr data-item="${r.item_id}">
        ${editable ? `<td><input type="checkbox" class="pick" ${r.supplier_id ? "checked" : "disabled"} /></td>` : ""}
        <td><strong>${esc(r.name)}</strong><div class="sub">${esc(r.cat)} · low-stock level ${fmtNum(r.min)}</div></td>
        <td class="num ${r.qty <= 0 ? "neg" : ""}">${fmtNum(r.qty)} ${esc(r.unit)}</td>
        <td class="num">${fmtNum(r.daily_use)}</td><td class="num">${r.days_left ?? "—"}</td><td class="num">${fmtNum(r.on_order)}</td>
        <td>${r.supplier ? esc(r.supplier) : `<span class="badge warn">No supplier set</span>`}</td>
        <td class="num">${editable ? `<input class="qty-input" type="number" min="0" step="1" value="${r.suggested_purchase_qty}" />` : fmtNum(r.suggested_purchase_qty)} ${esc(r.purchase_unit)}
          ${r.units_per_purchase > 1 ? `<div class="sub">= ${fmtNum(r.suggested_purchase_qty * r.units_per_purchase)} ${esc(r.unit)}</div>` : ""}</td></tr>`
        )
        .join("")}</tbody></table></div>
    ${rows.some((r) => !r.supplier_id) ? `<p class="muted small-print">Items without a supplier can't be ordered from here. Set their main supplier on the Stock page.</p>` : ""}
    ${editable ? `<div class="dialog-actions"><span class="spacer"></span><button class="btn primary" id="make-pos">Create draft orders</button></div>` : ""}`;
  $("#make-pos")?.addEventListener("click", async () => {
    const lines = $$("tbody tr", body)
      .filter((tr) => $(".pick", tr)?.checked)
      .map((tr) => ({ item_id: Number(tr.dataset.item), qty: $(".qty-input", tr).value }))
      .filter((l) => Number(l.qty) > 0);
    if (!lines.length) return toast("Tick at least one item", true);
    try {
      const r = await api("/reorder/create-pos", { method: "POST", body: { lines } });
      toast(`${r.created.length} draft order(s) created`);
      if (r.created.length === 1) go(`#/purchasing/po/${r.created[0].id}`);
      else go("#/purchasing/orders");
    } catch (ex) {
      toast(ex.message, true);
    }
  });
}

// ---------- purchase order ----------

async function poEditor(main, po) {
  const [suppliers, items] = await Promise.all([api("/suppliers"), api("/items")]);
  const p = po || { lines: [], supplier_id: "", expected_date: "", notes: "" };
  const itemOpts = (sel) => options(items.map((i) => [i.id, `${i.name} (${i.cat})`]), sel, { blank: "— choose item —" });
  const lineRow = (l = {}) => `<tr>
    <td><select name="item_id">${itemOpts(l.item_id)}</select></td>
    <td><input name="qty" type="number" min="0" step="0.001" class="num" value="${l.qty ?? ""}" /></td>
    <td><input name="unit" class="short" value="${esc(l.unit || "")}" /></td>
    <td><input name="units_per" type="number" min="0.001" step="0.001" class="num" value="${l.units_per ?? ""}" title="Stock units in one of these" /></td>
    <td><input name="unit_price" type="number" min="0" step="0.0001" class="num" value="${l.unit_price ?? ""}" /></td>
    <td class="num line-total">${l.line_total != null ? fmtMoney(l.line_total) : ""}</td>
    <td><button type="button" class="btn small ghost danger" data-del>✕</button></td></tr>`;
  main.innerHTML = `<div class="page-head"><a href="#/purchasing/orders" class="btn ghost small">← Orders</a><h1>${po ? `Edit ${esc(po.po_no)}` : "New purchase order"}</h1></div>
    <form class="card inv-form" id="po-form">
      <div class="row3">
        <label>Supplier <select name="supplier_id" required>${options(suppliers.filter((s) => s.active !== false), p.supplier_id, { blank: "— choose —" })}</select></label>
        <label>Delivery expected <input type="date" name="expected_date" value="${esc(p.expected_date || "")}" /></label>
        <span></span>
      </div>
      <div class="table-wrap lines-wrap"><table class="lines">
        <thead><tr><th>Item</th><th class="num">Qty</th><th>Unit</th><th class="num" title="Stock units per unit ordered">Stock units each</th><th class="num">Unit price (RM)</th><th class="num">Total</th><th></th></tr></thead>
        <tbody id="po-lines">${(p.lines.length ? p.lines : [{}]).map(lineRow).join("")}</tbody></table></div>
      <button type="button" class="btn small" id="po-add">+ Add line</button>
      <p class="right"><strong id="po-total"></strong></p>
      <label>Notes for the supplier <textarea name="notes" rows="2">${esc(p.notes || "")}</textarea></label>
      <p class="error" hidden></p>
      <div class="dialog-actions"><span class="spacer"></span><button class="btn primary">Save order</button></div>
    </form>`;
  const itemById = new Map(items.map((i) => [i.id, i]));
  const recalc = () => {
    let t = 0;
    $$("#po-lines tr").forEach((tr) => {
      const v = (Number($("[name=qty]", tr).value) || 0) * (Number($("[name=unit_price]", tr).value) || 0);
      t += v;
      $(".line-total", tr).textContent = v ? fmtMoney(v) : "";
    });
    $("#po-total").textContent = `Total ${fmtMoney(t)}`;
  };
  recalc();
  $("#po-add").addEventListener("click", () => $("#po-lines").insertAdjacentHTML("beforeend", lineRow()));
  $("#po-lines").addEventListener("click", (e) => e.target.closest("[data-del]") && (e.target.closest("tr").remove(), recalc()));
  $("#po-lines").addEventListener("input", (e) => {
    const tr = e.target.closest("tr");
    if (e.target.name === "item_id") {
      const it = itemById.get(Number(e.target.value));
      if (it) {
        $("[name=unit]", tr).value = it.purchase_unit || it.unit;
        $("[name=units_per]", tr).value = it.units_per_purchase || 1;
        if (it.last_cost != null) $("[name=unit_price]", tr).value = Math.round(it.last_cost * (it.units_per_purchase || 1) * 10000) / 10000;
      }
    }
    recalc();
  });
  $("#po-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = {
      supplier_id: f.supplier_id.value, expected_date: f.expected_date.value || null, notes: f.notes.value,
      lines: $$("#po-lines tr").map((tr) => ({
        item_id: $("[name=item_id]", tr).value, qty: $("[name=qty]", tr).value, unit: $("[name=unit]", tr).value,
        units_per: $("[name=units_per]", tr).value, unit_price: $("[name=unit_price]", tr).value,
      })).filter((l) => l.item_id && Number(l.qty) > 0),
    };
    try {
      if (!body.lines.length) throw new Error("Add at least one item with a quantity");
      const saved = await api(po ? `/purchase-orders/${po.id}` : "/purchase-orders", { method: po ? "PUT" : "POST", body });
      toast("Order saved");
      go(`#/purchasing/po/${saved.id}`);
    } catch (ex) {
      showFormError(f, ex.message);
    }
  });
}

async function poDetail(main, id) {
  const p = await api(`/purchase-orders/${id}`);
  const st = p.status;
  const btn = (show, idAttr, label, cls = "") => (show ? `<button class="btn ${cls}" id="${idAttr}">${label}</button>` : "");
  main.innerHTML = `<div class="page-head no-print"><a href="#/purchasing/orders" class="btn ghost small">← Orders</a><h1>${esc(p.po_no)}</h1>${poBadge(p)}<span class="spacer"></span>
      <button class="btn ghost" data-print>Print / PDF</button>
      ${btn(["draft", "submitted"].includes(st) && can("purchasing.edit"), "po-edit", "Edit")}
      ${btn(st === "draft" && can("purchasing.edit"), "po-submit", can("purchasing.approve") ? "Approve order" : "Submit for approval", "primary")}
      ${btn(st === "submitted" && can("purchasing.approve"), "po-approve", "Approve", "primary")}
      ${btn(st === "approved" && can("purchasing.edit"), "po-sent", "Mark as sent to supplier", "primary")}
      ${["approved", "sent", "partial"].includes(st) && can("receiving.edit") ? `<a class="btn primary" href="#/purchasing/receive/${p.id}">Receive delivery</a>` : ""}
      ${btn(["draft", "submitted", "approved", "sent", "partial"].includes(st) && can("purchasing.edit"), "po-cancel", st === "partial" ? "Close (rest not coming)" : "Cancel order", "ghost danger")}
    </div>
    <div class="card po-doc">
      <div class="po-head">
        <div><h2>${esc(state.settings.company_name || "")}</h2><p class="muted">Purchase order</p></div>
        <div class="right"><strong>${esc(p.po_no)}</strong><br>Date: ${fmtDate(p.order_date)}<br>Delivery by: ${fmtDate(p.expected_date) || "—"}</div>
      </div>
      <p><strong>To:</strong> ${esc(p.supplier_name)}${p.supplier_phone ? ` · ${esc(p.supplier_phone)}` : ""}${p.supplier_email ? ` · ${esc(p.supplier_email)}` : ""}${p.supplier_address ? `<br>${esc(p.supplier_address)}` : ""}</p>
      ${tableHtml(
        [["description", "Item"], ["qty", "Qty", "num"], ["unit", "Unit"], ["unit_price", "Unit price", "money4"], ["line_total", "Total", "money"],
          ...(["partial", "completed", "sent", "approved"].includes(st) ? [["received_qty", "Received", "num"], ["out", "Outstanding", "html"]] : [])],
        p.lines.map((l) => ({ ...l, out: l.backordered ? '<span class="muted">closed</span>' : fmtNum(l.outstanding) })),
        { totals: { line_total: p.total } }
      )}
      ${p.notes ? `<p><strong>Notes:</strong> ${esc(p.notes)}</p>` : ""}
      ${p.supplier_min_order && p.total < p.supplier_min_order ? `<p class="note no-print">This supplier's minimum order is ${fmtMoney(p.supplier_min_order)}.</p>` : ""}
      ${p.cancel_reason ? `<p class="note no-print">${st === "cancelled" ? "Cancelled" : "Closed"}: ${esc(p.cancel_reason)}</p>` : ""}
      <p class="muted small-print">Created by ${esc(p.created_by || "")}${p.approved_by ? ` · approved by ${esc(p.approved_by)}` : ""}</p>
    </div>
    <div class="grid2 section no-print">
      <div class="card"><h3>Deliveries</h3>${tableHtml(
        [["link", "Delivery", "html"], ["received_date", "Date", "date"], ["st", "Status", "html"], ["received_by", "By"]],
        p.receipts.map((g) => ({ ...g, link: `<a href="#/purchasing/grn/${g.id}">${esc(g.grn_no)}</a>`, st: badge(...GRN_STATUS[g.status]) })),
        { empty: "Nothing received yet." }
      )}</div>
      <div class="card"><h3>Invoices</h3>${tableHtml(
        [["link", "Invoice", "html"], ["invoice_date", "Date", "date"], ["status", "Status", null, invoiceStatusText], ["total", "Total", "money"]],
        p.invoices.map((v) => ({ ...v, link: can("invoices.view") ? `<a href="#/invoices/${v.id}">${esc(v.invoice_no || "#" + v.id)}</a>` : esc(v.invoice_no || "") })),
        { empty: "No invoice linked yet. Enter the PO number on the invoice to link it." }
      )}</div>
    </div>`;
  const act = (fn, msg) => async () => {
    try {
      await fn();
      toast(msg);
      poDetail(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  };
  $("#po-edit")?.addEventListener("click", () => poEditor(main, p));
  $("#po-submit")?.addEventListener("click", act(() => api(`/purchase-orders/${id}/submit`, { method: "POST" }), "Order submitted"));
  $("#po-approve")?.addEventListener("click", act(() => api(`/purchase-orders/${id}/approve`, { method: "POST" }), "Order approved"));
  $("#po-sent")?.addEventListener("click", act(() => api(`/purchase-orders/${id}/sent`, { method: "POST" }), "Marked as sent"));
  $("#po-cancel")?.addEventListener("click", async () => {
    const reason = await confirmDialog(st === "partial" ? "Close order" : "Cancel order", st === "partial" ? "The rest of this order will not be expected any more." : "Cancel this order?", { okLabel: "Yes", input: "Reason" });
    if (reason) act(() => api(`/purchase-orders/${id}/cancel`, { method: "POST", body: { reason } }), "Done")();
  });
}

// ---------- receiving ----------

async function receiveForm(main, poId) {
  const po = poId ? await api(`/purchase-orders/${poId}`) : null;
  const [suppliers, items] = await Promise.all([api("/suppliers"), po ? Promise.resolve([]) : api("/items")]);
  const lines = po
    ? po.lines.filter((l) => l.outstanding > 0).map((l) => ({ ...l, po_line_id: l.id, received: l.outstanding }))
    : [{}];
  const itemOpts = (sel) => options(items.map((i) => [i.id, `${i.name} (${i.unit})`]), sel, { blank: "— choose —" });
  const row = (l) => `<tr data-line="${l.po_line_id || ""}">
    <td>${po ? `<strong>${esc(l.description)}</strong><div class="sub">ordered ${fmtNum(l.qty)} ${esc(l.unit || "")}, outstanding ${fmtNum(l.outstanding)}</div>` : `<select name="item_id">${itemOpts()}</select>`}</td>
    <td><input name="received_qty" type="number" min="0" step="0.001" class="num" value="${l.received ?? ""}" /></td>
    <td><input name="rejected_qty" type="number" min="0" step="0.001" class="num" value="" placeholder="0" /></td>
    <td><input name="reject_reason" placeholder="damaged / short / wrong item" /></td>
    ${can("costs.view") ? `<td><input name="unit_price" type="number" min="0" step="0.0001" class="num" value="${l.unit_price ?? ""}" /></td>` : ""}
    <td><input name="batch" class="short" /></td>
    <td><input name="exp" type="date" /></td>
    <td><input name="substitute_note" placeholder="if a different product came" /></td>
    ${po ? "" : `<td><button type="button" class="btn small ghost danger" data-del>✕</button></td>`}</tr>`;
  main.innerHTML = `<div class="page-head"><a href="${po ? `#/purchasing/po/${po.id}` : "#/purchasing/deliveries"}" class="btn ghost small">← Back</a>
      <h1>Receive delivery${po ? ` for ${esc(po.po_no)}` : ""}</h1></div>
    <form class="card inv-form" id="grn-form">
      <p class="muted">Enter what actually arrived. Leave the received quantity at 0 for anything that didn't come; it stays on order. Record damaged, short or wrong goods as rejected with a reason.</p>
      <div class="row3">
        ${po ? `<label>Supplier <input value="${esc(po.supplier_name)}" disabled /></label>` : `<label>Supplier <select name="supplier_id" required>${options(suppliers.filter((s) => s.active !== false), "", { blank: "— choose —" })}</select></label>`}
        <label>Date received <input type="date" name="received_date" value="${today()}" /></label>
        <label>Delivery order / ref no <input name="delivery_ref" /></label>
      </div>
      <div class="table-wrap lines-wrap"><table class="lines">
        <thead><tr><th>Item</th><th class="num">Received</th><th class="num">Rejected</th><th>Reject reason</th>${can("costs.view") ? `<th class="num">Unit price</th>` : ""}<th>Batch</th><th>Expiry</th><th>Substitution</th>${po ? "" : "<th></th>"}</tr></thead>
        <tbody id="grn-lines">${lines.map(row).join("") || `<tr><td colspan="8" class="muted">Everything on this order has been received.</td></tr>`}</tbody></table></div>
      ${po ? "" : `<button type="button" class="btn small" id="grn-add">+ Add line</button>`}
      <label>Photo of delivery order (optional) <input type="file" name="doc" accept="image/*,application/pdf" capture="environment" /></label>
      <label>Notes <textarea name="notes" rows="2"></textarea></label>
      <p class="error" hidden></p>
      <div class="dialog-actions"><span class="spacer"></span><button class="btn primary">Save delivery</button></div>
    </form>`;
  $("#grn-add")?.addEventListener("click", () => $("#grn-lines").insertAdjacentHTML("beforeend", row({})));
  $("#grn-lines").addEventListener("click", (e) => e.target.closest("[data-del]") && e.target.closest("tr").remove());
  $("#grn-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const btnEl = $("button.primary", f);
    btnEl.disabled = true;
    try {
      const document_ids = [];
      const file = f.doc.files[0];
      if (file) document_ids.push((await uploadFile(isImage(file) ? (await prepareImage(file)).blob : file, file.name)).id);
      const v = (tr, n) => $(`[name=${n}]`, tr)?.value || null;
      const body = {
        po_id: po?.id || null, supplier_id: f.supplier_id?.value || null, received_date: f.received_date.value, delivery_ref: f.delivery_ref.value, notes: f.notes.value, document_ids,
        lines: $$("#grn-lines tr").filter((tr) => $("[name=received_qty]", tr)).map((tr) => ({
          po_line_id: tr.dataset.line || null, item_id: v(tr, "item_id"), received_qty: v(tr, "received_qty") || 0, rejected_qty: v(tr, "rejected_qty") || 0,
          reject_reason: v(tr, "reject_reason"), unit_price: v(tr, "unit_price"), batch: v(tr, "batch"), exp: v(tr, "exp"), substitute_note: v(tr, "substitute_note"),
        })),
      };
      const g = await api("/goods-receipts", { method: "POST", body });
      toast(g.status === "posted" ? "Delivery saved and added to stock" : "Delivery saved. A manager needs to approve it before stock is added.");
      go(`#/purchasing/grn/${g.id}`);
    } catch (ex) {
      showFormError(f, ex.message);
      btnEl.disabled = false;
    }
  });
}

async function grnDetail(main, id) {
  const g = await api(`/goods-receipts/${id}`);
  main.innerHTML = `<div class="page-head"><a href="#/purchasing/deliveries" class="btn ghost small">← Deliveries</a><h1>${esc(g.grn_no)}</h1>${badge(...GRN_STATUS[g.status])}<span class="spacer"></span>
      ${g.status === "pending_approval" && can("receiving.approve") ? `<button class="btn ghost danger" id="grn-reject">Reject</button><button class="btn primary" id="grn-approve">Approve & add to stock</button>` : ""}</div>
    ${g.needs_approval_reasons?.length && g.status === "pending_approval" ? `<div class="checks"><strong>Needs a manager because:</strong><ul>${g.needs_approval_reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></div>` : ""}
    ${g.reject_reason ? `<p class="note bad">Rejected: ${esc(g.reject_reason)}</p>` : ""}
    <div class="card section"><dl class="facts">
      <dt>Supplier</dt><dd>${esc(g.supplier_name || "")}</dd>
      <dt>Purchase order</dt><dd>${g.po_id ? `<a href="#/purchasing/po/${g.po_id}">${esc(g.po_no)}</a>` : "None (unplanned)"}</dd>
      <dt>Received</dt><dd>${fmtDate(g.received_date)} by ${esc(g.received_by || "")}</dd>
      ${g.delivery_ref ? `<dt>Delivery order</dt><dd>${esc(g.delivery_ref)}</dd>` : ""}
      ${g.approved_by ? `<dt>${g.status === "rejected" ? "Rejected" : "Approved"} by</dt><dd>${esc(g.approved_by)}</dd>` : ""}
      ${g.notes ? `<dt>Notes</dt><dd>${esc(g.notes)}</dd>` : ""}
      ${g.documents.length ? `<dt>Files</dt><dd>${g.documents.map((d) => `<button class="link" data-doc-open="${d.id}">${esc(d.filename)}</button>`).join(", ")}</dd>` : ""}
    </dl></div>
    <div class="section">${tableHtml(
      [["description", "Item"], ["received_qty", "Received", "num"], ["rejected_qty", "Rejected", "num"], ["reject_reason", "Reason"],
        ...(can("costs.view") ? [["unit_price", "Price", "money4"], ["ordered_price", "PO price", "money4"]] : []), ["batch", "Batch"], ["exp", "Expiry", "date"], ["substitute_note", "Substitution"]],
      g.lines
    )}</div>`;
  $$("[data-doc-open]", main).forEach((b) => b.addEventListener("click", async () => window.open(await documentUrl(b.dataset.docOpen), "_blank")));
  $("#grn-approve")?.addEventListener("click", async () => {
    try {
      await api(`/goods-receipts/${id}/approve`, { method: "POST" });
      toast("Approved and added to stock");
      grnDetail(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  });
  $("#grn-reject")?.addEventListener("click", async () => {
    const reason = await confirmDialog("Reject delivery", "Nothing will be added to stock.", { okLabel: "Reject", input: "Reason" });
    if (!reason) return;
    await api(`/goods-receipts/${id}/reject`, { method: "POST", body: { reason } });
    grnDetail(main, id);
  });
}
