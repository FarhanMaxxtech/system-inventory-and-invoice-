"use strict";
// Cup supply: cups and lids sold to other shops. Everything on these pages comes from one request,
// so moving between orders and shops needs no extra loading.

const supply = { d: null, filter: "all", month: today().slice(0, 7) };
const loadSupply = async () => (supply.d = await api("/supply"));
const supplyShop = (id) => supply.d.shops.find((s) => s.id === Number(id));
const supplyCup = (id) => supply.d.products.find((p) => p.id === Number(id));
const supplyOrder = (id) => supply.d.orders.find((o) => o.id === Number(id));
const cupPrice = (shop, cup) => shop?.prices[cup.id] ?? cup.price;
const sumOf = (list, f) => Math.round(list.reduce((t, x) => t + f(x), 0) * 100) / 100;
const cupsIn = (o) => sumOf(o.lines, (l) => l.qty);
const cupsText = (o) => o.lines.map((l) => `${fmtNum(l.qty)} × ${l.item_name}`).join(", ");
const cupCount = (n) => `${fmtNum(n)} item${n === 1 ? "" : "s"}`;
const termText = (s) => (s.terms_days ? `within ${s.terms_days} days` : "on delivery");

function supplyBadge(o) {
  if (o.cancelled) return badge("Cancelled");
  if (!o.delivered_on) return badge("To deliver", "warn");
  if (!can("supply.pay")) return badge("Delivered", "ok"); // payments are the owner's
  if (o.left <= 0) return badge("Paid", "ok");
  if (o.late) return badge("Late", "bad");
  return badge(o.left < o.total ? "Part paid" : "Not paid", "warn");
}
function supplyOrders(list, empty) {
  if (!list.length) return `<div class="table-wrap"><p class="empty">${esc(empty)}</p></div>`;
  return `<div class="table-wrap supply-table"><table><thead><tr><th>Order</th><th>Shop</th><th class="hide-sm">Cups</th><th>Status</th><th class="num">Total</th></tr></thead>
    <tbody>${list.map((o) => `<tr class="clickable" data-open="#/supplyorders/${o.id}"><td><a class="link item-name" href="#/supplyorders/${o.id}">${esc(o.no)}</a><div class="sub">${fmtDate(o.order_date)}</div></td>
      <td>${esc(supplyShop(o.shop_id).name)}</td><td class="hide-sm">${esc(cupsText(o))}</td><td>${supplyBadge(o)}</td><td class="num">${fmtMoney(o.total)}</td></tr>`).join("")}</tbody></table></div>`;
}

// Buttons say what they do with data-supply; rows open with data-open.
function wireSupply(main) {
  $$("[data-supply]", main).forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await supplyActions[b.dataset.supply](b.dataset.id);
      } catch (ex) {
        toast(ex.message, true);
      }
    })
  );
  $$("[data-open]", main).forEach((r) => r.addEventListener("click", (e) => !e.target.closest("a") && go(r.dataset.open)));
}
const supplyBtn = (perm, action, text, cls = "", id = "") => (can(perm) ? `<button class="btn ${cls}" data-supply="${action}" data-id="${id}">${text}</button>` : "");

// ---------- pop-ups ----------

const shopPicker = (id) => `<div class="field"><span class="field-label">Shop</span><div class="seg">${supply.d.shops
  .map((s) => `<label><input type="radio" name="shop_id" value="${s.id}" ${s.id === id ? "checked" : ""} /><span>${esc(s.name)}</span></label>`).join("")}</div></div>`;

function supplyOrderDialog(shopId, order = null) {
  const d = supply.d;
  if (!d.shops.length) return toast("Add the shop first, in Shops", true);
  const inOrder = (id) => order?.lines.find((l) => l.item_id === id);
  const cups = d.products.filter((p) => p.active || inOrder(p.id));
  if (!cups.some((c) => c.price != null || d.shops.some((s) => s.prices[c.id] != null))) return toast("Set your selling prices first, in Cups & prices", true);
  const priceNow = (shop, c) => (order?.shop_id === shop.id && inOrder(c.id) ? inOrder(c.id).price : cupPrice(shop, c));
  const form = openDialog({
    title: order ? `Change ${order.no}` : "New order",
    submitLabel: "Save order",
    body: `${shopPicker(order?.shop_id || Number(shopId) || d.shops[0].id)}
      <div class="field"><span class="field-label">How many?</span><div class="cup-lines">${cups.map((c) => `<label class="cup-line"><span><strong>${esc(c.name)}</strong><span class="sub" data-info="${c.id}"></span></span>
        <input type="number" min="0" step="any" inputmode="decimal" placeholder="0" data-cup="${c.id}" value="${inOrder(c.id)?.qty ?? ""}" /></label>`).join("")}</div></div>
      <div class="count-result" id="supply-total"></div>
      <label>Deliver on <input type="date" name="due_date" value="${esc(order?.due_date || today())}" required /></label>
      <label>Note (optional) <input name="note" value="${esc(order?.note || "")}" /></label>`,
    onSubmit: async (f) => {
      const body = {
        shop_id: f.shop_id.value, due_date: f.due_date.value, note: f.note.value,
        lines: $$("[data-cup]", f).filter((i) => Number(i.value) > 0).map((i) => ({ item_id: Number(i.dataset.cup), qty: i.value })),
      };
      const saved = await api(order ? `/supply/orders/${order.id}` : "/supply/orders", { method: order ? "PUT" : "POST", body });
      toast("Order saved");
      go(`#/supplyorders/${saved.id}`);
    },
  });
  const show = () => {
    const shop = supplyShop(form.shop_id.value);
    let total = 0;
    let short = false;
    $$("[data-cup]", form).forEach((i) => {
      const c = supplyCup(i.dataset.cup);
      const qty = Number(i.value) || 0;
      const price = priceNow(shop, c);
      total += Math.round(qty * (price || 0) * 100) / 100;
      if (qty > c.stock) short = true;
      i.disabled = price == null;
      if (price == null) i.value = "";
      const info = $(`[data-info="${c.id}"]`, form);
      info.textContent = `${price == null ? "No price yet" : fmtMoney(price)} · ${fmtNum(c.stock)} in stock`;
      info.classList.toggle("neg", qty > c.stock);
    });
    $("#supply-total", form).innerHTML = `Total <strong>${fmtMoney(total)}</strong>${short ? `<div class="neg">Not enough in stock yet. You can save it, but not deliver it.</div>` : ""}`;
  };
  form.addEventListener("input", show);
  show();
}

const supplyActions = {
  order: (shopId) => supplyOrderDialog(shopId),
  edit: (id) => supplyOrderDialog(null, supplyOrder(id)),
  async cancel(id) {
    if (!(await confirmDialog("Cancel order", "The shop doesn't want these cups any more?", { okLabel: "Cancel order" }))) return;
    await api(`/supply/orders/${id}/cancel`, { method: "POST" });
    toast("Order cancelled");
    route();
  },
  deliver(id) {
    const o = supplyOrder(id);
    openDialog({
      title: `Deliver ${o.no}`,
      submitLabel: "Delivered",
      body: `<p><strong>${esc(supplyShop(o.shop_id).name)}</strong></p>
        <dl class="facts wide">${o.lines.map((l) => `<dt>${esc(l.item_name)}</dt><dd>${fmtNum(l.qty)}</dd>`).join("")}</dl>
        <label>Date <input type="date" name="delivered_on" value="${today()}" max="${today()}" required /></label>
        ${photoInput("Photo of the signed delivery note (optional)")}
        <p class="hint">The cups come off the Stock page and ${fmtMoney(o.total)} is added to what this shop owes.</p>`,
      onSubmit: async (f) => {
        await api(`/supply/orders/${o.id}/deliver`, { method: "POST", body: { delivered_on: f.delivered_on.value, document_id: await uploadCashProof(f.proof.files[0]) } });
        toast("Delivered, stock updated");
        route();
      },
    });
  },
  async undo(id) {
    if (!(await confirmDialog("Undo delivery", "The cups go back on the Stock page and the order waits for delivery again.", { okLabel: "Undo delivery" }))) return;
    await api(`/supply/orders/${id}/undo-delivery`, { method: "POST" });
    toast("Delivery undone");
    route();
  },
  async photo(id) {
    window.open(URL.createObjectURL(await api(`/supply/orders/${id}/photo`, { blob: true })), "_blank");
  },
  pay(shopId) {
    const d = supply.d;
    const first = supplyShop(shopId) || d.shops.find((s) => s.owed > 0);
    if (!first) return toast("No shop owes you anything", true);
    const bank = d.accounts.find((a) => a.kind === "bank") || d.accounts[0];
    const form = openDialog({
      title: "Payment received",
      body: `${shopPicker(first.id)}
        <label>Amount (RM) <input type="number" name="amount" min="0.01" step="0.01" inputmode="decimal" required class="big-input" /></label>
        <div class="count-result" id="supply-left"></div>
        ${bank ? accountPicker(d.accounts, bank.id, "Into") : ""}
        <label>Date <input type="date" name="paid_on" value="${today()}" max="${today()}" required /></label>
        ${photoInput("Photo of the slip (optional)")}
        ${bank ? `<p class="hint">This also shows in Cash flow as money in, so don't key it in there again.</p>` : ""}`,
      onSubmit: async (f) => {
        const fd = Object.fromEntries(new FormData(f));
        await api("/supply/payments", { method: "POST", body: { shop_id: fd.shop_id, amount: fd.amount, account_id: fd.account_id, paid_on: fd.paid_on, document_id: await uploadCashProof(f.proof.files[0]) } });
        toast("Payment saved");
        route();
      },
    });
    const show = () => {
      const { owed } = supplyShop(form.shop_id.value);
      $("#supply-left", form).innerHTML = `Owes ${fmtMoney(owed)} now. After this: <strong>${fmtMoney(Math.max(0, owed - Number(form.amount.value || 0)))}</strong>`;
    };
    const fill = () => {
      const { owed } = supplyShop(form.shop_id.value);
      form.amount.value = owed > 0 ? owed.toFixed(2) : "";
      show();
    };
    form.addEventListener("change", (e) => e.target.name === "shop_id" && fill());
    form.amount.addEventListener("input", show);
    fill();
  },
  async unpay(id) {
    const p = supply.d.payments.find((x) => x.id === Number(id));
    if (!(await confirmDialog("Delete payment", `Delete the payment of ${fmtMoney(p.amount)}? It also goes from Cash flow, and the shop owes it again.`, { okLabel: "Delete" }))) return;
    await api(`/supply/payments/${id}`, { method: "DELETE" });
    toast("Payment deleted");
    route();
  },
  slip: (docId) => openCashProof(docId),
  shop(id) {
    const s = supplyShop(id) || { name: "", contact: "", address: "", terms_days: 0, prices: {} };
    const terms = [...new Set([0, 7, 14, 30, s.terms_days])].sort((a, b) => a - b);
    const cups = supply.d.products.filter((p) => p.active || s.prices[p.id] != null);
    openDialog({
      title: s.id ? `Change ${s.name}` : "Add shop",
      body: `<label>Shop name <input name="name" required value="${esc(s.name)}" /></label>
        <label>Contact person and phone <input name="contact" value="${esc(s.contact || "")}" /></label>
        <label>Address (optional) <input name="address" value="${esc(s.address || "")}" /></label>
        <div class="field"><span class="field-label">When do they pay?</span><div class="seg">${terms.map((t) => `<label><input type="radio" name="terms_days" value="${t}" ${t === s.terms_days ? "checked" : ""} /><span>${t ? `${t} days` : "On delivery"}</span></label>`).join("")}</div></div>
        <details><summary>Special prices for this shop</summary><p class="hint">Leave empty to use the normal price.</p>
          <div class="cup-lines">${cups.map((c) => `<label class="cup-line"><span>${esc(c.name)}</span><input type="number" min="0" step="0.01" inputmode="decimal" placeholder="${c.price == null ? "" : c.price.toFixed(2)}" data-price="${c.id}" value="${s.prices[c.id] ?? ""}" /></label>`).join("")}</div></details>`,
      actions: s.id && !supply.d.orders.some((o) => o.shop_id === s.id)
        ? [{ label: "Delete", cls: "danger", onClick: async () => { await api(`/supply/shops/${s.id}`, { method: "DELETE" }); toast("Shop deleted"); go("#/supplyshops"); } }] : [],
      onSubmit: async (f) => {
        const saved = await api(s.id ? `/supply/shops/${s.id}` : "/supply/shops", {
          method: s.id ? "PUT" : "POST",
          body: { name: f.name.value, contact: f.contact.value, address: f.address.value, terms_days: f.terms_days.value, prices: Object.fromEntries($$("[data-price]", f).map((i) => [i.dataset.price, i.value])) },
        });
        toast("Saved");
        go(`#/supplyshops/${saved.id}`);
      },
    });
  },
  price(id) {
    const c = supplyCup(id);
    openDialog({
      title: c.name,
      body: `<label>We sell one for (RM) <input type="number" name="price" min="0.01" step="0.01" inputmode="decimal" class="big-input" value="${c.price ?? ""}" required /></label>
        <p class="hint">One means 1 of what the Stock page counts. ${c.cost > 0 ? `We pay ${fmtMoney(c.cost)}. ` : ""}Orders already made keep their old price.</p>`,
      actions: [{ label: "Stop selling", cls: "danger", onClick: async () => { await api(`/supply/products/${c.id}`, { method: "DELETE" }); toast("Removed from the list"); route(); } }],
      onSubmit: async (f) => {
        await api(`/supply/products/${c.id}`, { method: "PUT", body: { price: f.price.value } });
        toast("Saved");
        route();
      },
    });
  },
  async addcup() {
    const listed = new Set(supply.d.products.filter((p) => p.active).map((p) => p.id));
    const items = (await api("/items")).filter((i) => !listed.has(i.id));
    openDialog({
      title: "Add cup or lid",
      body: `<label>Item from the Stock page <select name="item" required>${options(items.map((i) => [i.id, `${i.name} (${i.cat})`]), "", { blank: "Choose…" })}</select></label>
        <label>We sell one for (RM) <input type="number" name="price" min="0.01" step="0.01" inputmode="decimal" class="big-input" required /></label>
        <p class="hint">Not in the list? Add it on the Stock page first.</p>`,
      onSubmit: async (f) => {
        await api(`/supply/products/${f.item.value}`, { method: "PUT", body: { price: f.price.value } });
        toast("Added");
        route();
      },
    });
  },
};

// ---------- pages ----------

function supplyView(name, title, render) {
  registerView(name, {
    title,
    nav: true,
    order: 9,
    perm: "supply.view",
    async load(main, [id]) {
      await loadSupply();
      main.innerHTML = render(id);
      wireSupply(main);
      // On a phone the five tabs don't all fit: bring the open one into sight.
      const on = $("#tabs .active");
      if (on) $("#tabs").scrollLeft = on.offsetLeft - 60;
    },
  });
}

supplyView("supply", "Cup supply", () => {
  const { shops, orders, products } = supply.d;
  const waiting = orders.filter((o) => !o.delivered_on && !o.cancelled).sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
  const owing = shops.filter((s) => s.owed > 0);
  const late = sumOf(owing, (s) => s.late);
  const done = orders.filter((o) => o.delivered_on?.startsWith(supply.d.today.slice(0, 7)));
  const steps = [
    !products.some((p) => p.active && p.price != null) && `<a href="#/supplyprices">Set your selling prices</a>`,
    !shops.length && `<a href="#/supplyshops">Add the shops you supply</a>`,
  ].filter(Boolean);
  return `${steps.length ? `<p class="note">To start: ${steps.join(", then ")}.</p>` : ""}
    <div class="cash-buttons two">${supplyBtn("supply.edit", "order", "+ New order", "primary")}${supplyBtn("supply.pay", "pay", "Payment received", "in")}</div>
    <div class="money-cards ${can("supply.pay") ? "three" : ""}">
      ${!can("supply.pay") ? "" : `<div class="card money-card"><span class="muted">Shops owe us</span><span class="money-big">${fmtMoney(sumOf(owing, (s) => s.owed))}</span>${late ? `<span class="neg">${fmtMoney(late)} is late</span>` : `<span class="muted">Nothing late</span>`}</div>`}
      <div class="card money-card"><span class="muted">Orders to deliver</span><span class="money-big">${waiting.length}</span><span class="muted">${cupCount(sumOf(waiting, cupsIn))}</span></div>
      <div class="card money-card"><span class="muted">Delivered this month</span><span class="money-big">${fmtMoney(sumOf(done, (o) => o.total))}</span><span class="muted">${cupCount(sumOf(done, cupsIn))}</span></div>
    </div>
    <div class="grid2 top">
      <section><h2 class="section">To deliver</h2><div class="card rows">${waiting.map((o) => `<div class="acc-row"><div><a href="#/supplyorders/${o.id}"><strong>${esc(supplyShop(o.shop_id).name)}</strong></a> <span class="muted">${esc(o.no)}</span>
        <div class="sub"><span class="${o.due_date < supply.d.today ? "neg" : ""}">${fmtDate(o.due_date)}</span> · ${esc(cupsText(o))}</div></div>${supplyBtn("supply.edit", "deliver", "Delivered", "small", o.id)}</div>`).join("") || `<p class="empty">Nothing waiting.</p>`}</div></section>
      ${!can("supply.pay") ? "" : `<section><h2 class="section">Who owes us</h2><div class="card rows">${owing.map((s) => `<div class="acc-row"><div><a href="#/supplyshops/${s.id}"><strong>${esc(s.name)}</strong></a> ${s.late ? badge("Late", "bad") : ""}
        <div class="sub">Pays ${termText(s)}</div></div><strong class="nowrap">${fmtMoney(s.owed)}</strong></div>`).join("") || `<p class="empty">Nobody owes anything.</p>`}</div></section>`}
    </div>`;
});

supplyView("supplyorders", "Orders", (id) => {
  if (id) return supplyOrderPage(supplyOrder(id));
  const tests = { all: () => true, todo: (o) => !o.delivered_on && !o.cancelled, unpaid: (o) => o.left > 0, paid: (o) => o.delivered_on && o.left <= 0 };
  return `<div class="toolbar"><div class="chips">${[["all", "All"], ["todo", "To deliver"], ...(can("supply.pay") ? [["unpaid", "Not paid"], ["paid", "Paid"]] : [])].map(([k, l]) => `<button class="chip ${supply.filter === k ? "active" : ""}" data-supply="filter" data-id="${k}">${l}</button>`).join("")}</div>
      <span class="spacer"></span>${supplyBtn("supply.edit", "order", "+ New order", "primary")}</div>
    ${supplyOrders(supply.d.orders.filter(tests[supply.filter]), "No orders here.")}`;
});
supplyActions.filter = (k) => ((supply.filter = k), route());

function supplyOrderPage(o) {
  if (!o) return `<p class="empty">Order not found.</p>`;
  const s = supplyShop(o.shop_id);
  const open = !o.delivered_on && !o.cancelled;
  return `<div class="page-head no-print"><a class="btn ghost small" href="#/supplyorders">← Orders</a><h1>${esc(o.no)}</h1>${supplyBadge(o)}<span class="spacer"></span>
      ${o.document_id ? `<button class="btn ghost" data-supply="photo" data-id="${o.id}">Signed note</button>` : ""}
      ${o.delivered_on ? supplyBtn("supply.prices", "undo", "Undo delivery", "ghost", o.id) : ""}
      <button class="btn ghost" data-print>Print / PDF</button>
      ${open ? supplyBtn("supply.edit", "cancel", "Cancel order", "ghost danger", o.id) + supplyBtn("supply.edit", "edit", "Change", "", o.id) + supplyBtn("supply.edit", "deliver", "Mark as delivered", "primary", o.id) : ""}
      ${o.left > 0 ? supplyBtn("supply.pay", "pay", "Payment received", "primary", s.id) : ""}</div>
    <div class="card supply-doc"><div class="po-head"><div><img class="brand-logo" src="logo.png" alt="${esc(state.settings.company_name || "")}" /><span class="legal-name">${esc(state.settings.legal_name ?? "Forsee Joy Sdn Bhd")}</span></div>
        <div class="right"><strong>${o.delivered_on ? "Invoice" : "Delivery order"} ${esc(o.no)}</strong><br>Ordered ${fmtDate(o.order_date)}<br>${o.delivered_on ? `Delivered ${fmtDate(o.delivered_on)}<br>Pay by ${fmtDate(o.pay_by)}` : `Deliver by ${fmtDate(o.due_date)}`}</div></div>
      <p><strong>To:</strong> ${esc(s.name)}${s.contact ? `<br><span class="muted">${esc(s.contact)}</span>` : ""}${s.address ? `<br><span class="muted">${esc(s.address)}</span>` : ""}</p>
      <div class="table-wrap supply-table"><table><thead><tr><th>Cup or lid</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead>
        <tbody>${o.lines.map((l) => `<tr><td>${esc(l.item_name)}</td><td class="num">${fmtNum(l.qty)}</td><td class="num">${fmtMoney(l.price)}</td><td class="num">${fmtMoney(l.qty * l.price)}</td></tr>`).join("")}</tbody>
        <tfoot><tr><td><strong>Total</strong></td><td class="num"><strong>${fmtNum(cupsIn(o))}</strong></td><td></td><td class="num"><strong>${fmtMoney(o.total)}</strong></td></tr>
        ${o.delivered_on && o.left < o.total ? `<tr><td>Paid</td><td></td><td></td><td class="num pos">${fmtMoney(o.total - o.left)}</td></tr><tr><td><strong>Still to pay</strong></td><td></td><td></td><td class="num"><strong>${fmtMoney(o.left)}</strong></td></tr>` : ""}</tfoot></table></div>
      ${o.note ? `<p><strong>Note:</strong> ${esc(o.note)}</p>` : ""}
      <p class="muted small-print no-print">Entered by ${esc(o.created_by || "")}${o.delivered_by ? ` · delivery marked by ${esc(o.delivered_by)}` : ""}</p></div>`;
}

supplyView("supplyshops", "Shops", (id) => {
  if (id) return supplyShopPage(supplyShop(id));
  const { shops, orders } = supply.d;
  return `<div class="toolbar"><span class="muted">The shops that buy cups from us</span><span class="spacer"></span>${supplyBtn("supply.prices", "shop", "+ Add shop", "primary")}</div>
    ${!shops.length ? `<div class="table-wrap"><p class="empty">No shops yet.</p></div>` : `<div class="table-wrap supply-table"><table><thead><tr><th>Shop</th><th>Pays</th><th class="num hide-sm">Orders</th>${can("supply.pay") ? `<th class="num">Owes us</th>` : ""}</tr></thead>
    <tbody>${shops.map((s) => `<tr class="clickable" data-open="#/supplyshops/${s.id}"><td><a class="link item-name" href="#/supplyshops/${s.id}">${esc(s.name)}</a><div class="sub">${esc(s.contact || "")}</div></td><td>${termText(s)}</td>
      <td class="num hide-sm">${orders.filter((o) => o.shop_id === s.id && !o.cancelled).length}</td>${can("supply.pay") ? `<td class="num"><strong>${fmtMoney(s.owed)}</strong>${s.late ? `<div class="sub neg">late</div>` : ""}</td>` : ""}</tr>`).join("")}</tbody></table></div>`}`;
});

function supplyShopPage(s) {
  if (!s) return `<p class="empty">Shop not found.</p>`;
  const { orders, payments, products } = supply.d;
  const pays = payments.filter((p) => p.shop_id === s.id);
  return `<div class="page-head"><a class="btn ghost small" href="#/supplyshops">← Shops</a><h1>${esc(s.name)}</h1><span class="spacer"></span>
      ${supplyBtn("supply.prices", "shop", "Change", "", s.id)}${s.owed > 0 ? supplyBtn("supply.pay", "pay", "Payment received", "", s.id) : ""}${supplyBtn("supply.edit", "order", "+ New order", "primary", s.id)}</div>
    <div class="money-cards">${!can("supply.pay") ? "" : `<div class="card money-card"><span class="muted">Owes us</span><span class="money-big">${fmtMoney(s.owed)}</span>${s.late ? `<span class="neg">${fmtMoney(s.late)} is late</span>` : `<span class="muted">Nothing late</span>`}</div>`}
      <div class="card money-card"><span class="muted">Pays</span><span class="money-mid">${termText(s)}</span><span class="muted">${esc([s.contact, s.address].filter(Boolean).join(" · "))}</span></div></div>
    <h2 class="section">Orders</h2>${supplyOrders(orders.filter((o) => o.shop_id === s.id), "No orders yet.")}
    <div class="grid2 top">${!can("supply.pay") ? "" : `<section><h2 class="section">Payments</h2><div class="card rows">${pays.map((p) => `<div class="acc-row"><div>${fmtDate(p.paid_on)}<div class="sub">${p.account ? `Into ${esc(p.account)} · ` : ""}${esc(p.created_by || "")}</div></div>
        <span class="nowrap"><strong class="pos">${fmtMoney(p.amount)}</strong> ${p.document_id && can("cash.view") ? `<button class="btn ghost small" data-supply="slip" data-id="${p.document_id}">Slip</button>` : ""}${supplyBtn("supply.pay", "unpay", "Delete", "ghost small danger", p.id)}</span></div>`).join("") || `<p class="empty">No payments yet.</p>`}</div></section>`}
      <section><h2 class="section">Prices for this shop</h2><div class="card rows">${products.filter((c) => c.active).map((c) => `<div class="acc-row"><span>${esc(c.name)}</span><span class="nowrap">${s.prices[c.id] != null ? badge("Special", "ok") + " " : ""}<strong>${fmtMoney(cupPrice(s, c)) || "No price yet"}</strong></span></div>`).join("")}</div></section></div>`;
}

supplyView("supplyprices", "Cups & prices", () => {
  const cups = supply.d.products.filter((p) => p.active);
  return `<div class="toolbar"><span class="muted">These come from the Stock page, so the number left is the same in both places.</span><span class="spacer"></span>${supplyBtn("supply.prices", "addcup", "+ Add cup or lid", "primary")}</div>
    ${!cups.length ? `<div class="table-wrap"><p class="empty">No cups on the list yet.</p></div>` : `<div class="table-wrap supply-table"><table><thead><tr><th>Cup or lid</th><th class="num">In stock</th><th class="num hide-sm">We pay</th><th class="num">We sell</th><th class="num hide-sm">We earn</th><th></th></tr></thead>
    <tbody>${cups.map((c) => `<tr><td class="item-name">${esc(c.name)}</td><td class="num">${fmtNum(c.stock)}</td><td class="num hide-sm">${c.cost > 0 ? fmtMoney(c.cost) : "—"}</td><td class="num">${c.price == null ? badge("Set price", "warn") : fmtMoney(c.price)}</td>
      <td class="num hide-sm ${c.price != null && c.cost > c.price ? "neg" : "pos"}">${c.cost > 0 && c.price != null ? fmtMoney(c.price - c.cost) : "—"}</td><td class="actions-col">${supplyBtn("supply.prices", "price", c.price == null ? "Set price" : "Change", "small", c.id)}</td></tr>`).join("")}</tbody></table></div>`}
    <p class="hint">Prices are for 1 of what the Stock page counts. "We pay" is the item's average cost there. A shop can also have its own special price; set it on the shop's page.</p>`;
});

supplyView("supplyreport", "Monthly report", () => {
  const { orders, payments, shops } = supply.d;
  const list = orders.filter((o) => o.delivered_on?.startsWith(supply.month));
  const paid = payments.filter((p) => p.paid_on.startsWith(supply.month));
  // The profit is only known when every cup had a cost on the Stock page at delivery.
  const earned = (l) => (l.some((o) => o.lines.some((x) => x.unit_cost == null)) ? null : sumOf(l, (o) => o.total - sumOf(o.lines, (x) => x.qty * x.unit_cost)));
  const money = (n) => (n == null ? "—" : fmtMoney(n));
  const rows = shops
    .map((s) => ({ s, l: list.filter((o) => o.shop_id === s.id), paid: sumOf(paid.filter((p) => p.shop_id === s.id), (p) => p.amount) }))
    .filter((r) => r.l.length || r.paid);
  const cups = new Map();
  for (const l of list.flatMap((o) => o.lines)) {
    const c = cups.get(l.item_id) || cups.set(l.item_id, { name: l.item_name, qty: 0, sales: 0 }).get(l.item_id);
    c.qty += l.qty;
    c.sales += l.qty * l.price;
  }
  const line = (name, l, p, b = (x) => x) => `<tr><td>${b(name)}</td><td class="num">${b(fmtNum(sumOf(l, cupsIn)))}</td><td class="num">${b(fmtMoney(sumOf(l, (o) => o.total)))}</td><td class="num hide-sm">${b(money(earned(l)))}</td>${can("supply.pay") ? `<td class="num">${b(fmtMoney(p))}</td>` : ""}</tr>`;
  const next = shiftMonth(supply.month, 1);
  return `<div class="month-head"><h3>Cup supply report</h3><div class="month-pick"><button class="btn ghost small" data-supply="month" data-id="-1" aria-label="Previous month">‹</button><strong>${esc(monthLabel(supply.month))}</strong>
        <button class="btn ghost small" data-supply="month" data-id="1" aria-label="Next month" ${next > today().slice(0, 7) ? "disabled" : ""}>›</button></div>
      <div class="no-print"><button class="btn" data-supply="excel">Excel</button> <button class="btn" data-print>Print / PDF</button></div></div>
    <h2 class="section">By shop</h2>${!rows.length ? `<div class="table-wrap"><p class="empty">Nothing this month.</p></div>` : `<div class="table-wrap supply-table"><table><thead><tr><th>Shop</th><th class="num">Qty</th><th class="num">Sales</th><th class="num hide-sm">We earn</th>${can("supply.pay") ? `<th class="num">Paid to us</th>` : ""}</tr></thead>
      <tbody>${rows.map((r) => line(esc(r.s.name), r.l, r.paid)).join("")}</tbody><tfoot>${line("Total", list, sumOf(paid, (p) => p.amount), (x) => `<strong>${x}</strong>`)}</tfoot></table></div>`}
    ${cups.size ? `<h2 class="section">By cup</h2><div class="table-wrap supply-table"><table><thead><tr><th>Cup or lid</th><th class="num">Qty</th><th class="num">Sales</th></tr></thead><tbody>${[...cups.values()].map((c) => `<tr><td>${esc(c.name)}</td><td class="num">${fmtNum(c.qty)}</td><td class="num">${fmtMoney(c.sales)}</td></tr>`).join("")}</tbody></table></div>` : ""}
    <p class="hint">Counted on the day the cups are delivered.${can("supply.pay") ? ` "Paid to us" is money received this month, so it can include last month's cups.` : ""}${earned(list) == null ? ` "We earn" shows — when a cup had no cost on the Stock page.` : ""}</p>`;
});
supplyActions.month = (n) => ((supply.month = shiftMonth(supply.month, Number(n))), route());
supplyActions.excel = async () => downloadFile(`Cup supply ${monthLabel(supply.month)}.xlsx`, await api(`/supply/report.xlsx?month=${supply.month}`, { blob: true }));
