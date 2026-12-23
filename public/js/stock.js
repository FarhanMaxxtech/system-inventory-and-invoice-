"use strict";
// Stock list, item editor, stock in/out and the stock history ledger.

const stock = { items: [], summary: null, suppliers: [], filters: { q: "", cat: "", status: "", archived: false } };

const REASON_LABELS = {
  in: "Stock in", receive: "Received", return: "Returned", transfer_in: "Transfer in",
  out: "Used / sold", issue: "Issued to dept", staff_meal: "Staff meal", sampling: "Sampling", event: "Event", cleaning: "Cleaning use", transfer_out: "Transfer out",
  waste: "Wasted", spoilage: "Spoiled", breakage: "Broken", spillage: "Spilled", expired: "Expired", prep_loss: "Prep loss", complimentary: "Complimentary",
  correction: "Correction", count: "Stock count", invoice: "Invoice received", initial: "Opening balance", adjust: "Adjusted", supply: "Cup supply",
};
const TYPE_LABELS = { ingredient: "Ingredient", beverage: "Beverage", packaging: "Packaging", cleaning: "Cleaning material", stationery: "Stationery", equipment: "Equipment", resale: "Resale product", prep: "Prep (made in kitchen)" };

function itemStatus(item) {
  const warnDays = stock.summary?.expiry_warning_days ?? 14;
  const flags = [];
  if (item.qty <= 0) flags.push({ key: "out", cls: "bad", text: "Out of stock" });
  else if (item.qty <= item.min) flags.push({ key: "low", cls: "warn", text: "Low stock" });
  if (item.exp) {
    const d = daysUntil(item.exp);
    if (d < 0) flags.push({ key: "expiring", cls: "bad", text: "Expired" });
    else if (d <= warnDays) flags.push({ key: "expiring", cls: "warn", text: d === 0 ? "Expires today" : `Expires in ${d}d` });
  }
  if (!flags.length) flags.push({ key: "ok", cls: "ok", text: "OK" });
  return flags;
}

registerView("stock", {
  title: "Stock",
  perm: "stock.view",
  icon: "📦",
  order: 2,
  nav: true,
  async load(main) {
    main.innerHTML = `
      <div class="page-head"><h1>Stock</h1><span class="spacer"></span>
        <button class="btn ghost" id="export">Export</button>
        ${can("backup.import") ? `<label class="btn ghost">Import<input id="import-file" type="file" accept="application/json,.json" hidden /></label>` : ""}
        ${can("items.edit") ? `<button id="add-item" class="btn primary">+ Add item</button>` : ""}
      </div>
      <div id="summary" class="summary"></div>
      <div class="toolbar">
        <input id="search" type="search" placeholder="Search name, SKU or barcode…" value="${esc(stock.filters.q)}" />
        <select id="filter-cat"></select>
        <select id="filter-status">
          ${options([["", "All statuses"], ["attention", "Needs attention"], ["out", "Out of stock"], ["low", "Low stock"], ["expiring", "Expiring / expired"]], stock.filters.status)}
        </select>
        ${can("items.delete") ? `<label class="check"><input type="checkbox" id="show-archived" ${stock.filters.archived ? "checked" : ""}/> Archived</label>` : ""}
      </div>
      <div class="table-wrap">
        <table class="items">
          <thead><tr><th>Item</th><th class="num">Qty</th><th class="num hide-sm">Min</th>
            ${can("costs.view") ? `<th class="num hide-sm">Value</th>` : ""}
            <th class="hide-sm">Expiry</th><th>Status</th><th class="actions-col"></th></tr></thead>
          <tbody id="items-body"></tbody>
        </table>
        <p id="items-empty" class="empty" hidden>No items match.</p>
      </div>`;
    $("#search").addEventListener("input", (e) => ((stock.filters.q = e.target.value), renderItems()));
    $("#filter-cat").addEventListener("change", (e) => ((stock.filters.cat = e.target.value), renderItems()));
    $("#filter-status").addEventListener("change", (e) => ((stock.filters.status = e.target.value), renderItems()));
    $("#show-archived")?.addEventListener("change", (e) => ((stock.filters.archived = e.target.checked), loadItems()));
    $("#add-item")?.addEventListener("click", () => openItemDialog());
    $("#export").addEventListener("click", exportItems);
    $("#import-file")?.addEventListener("change", importItems);
    $("#items-body").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const item = stock.items.find((i) => i.id === Number(btn.closest("tr").dataset.id));
      if (!item) return;
      if (btn.dataset.act === "edit") openItemDialog(item);
      else if (btn.dataset.act === "restore") restoreItem(item);
      else if (btn.dataset.act === "history") go(`#/history/${item.id}`);
      else openAdjustDialog(item, btn.dataset.act);
    });
    await loadItems();
  },
});

async function loadItems() {
  const [items, summary, suppliers] = await Promise.all([
    api(`/items${stock.filters.archived ? "?archived=1" : ""}`),
    api("/summary"),
    api("/suppliers"),
  ]);
  Object.assign(stock, { items, summary, suppliers });
  renderSummary();
  renderCategories();
  renderItems();
}

function renderSummary() {
  const s = stock.summary;
  const tiles = [
    { label: "Items", value: s.total, filter: "" },
    { label: "Out of stock", value: s.out_of_stock, filter: "out", cls: s.out_of_stock ? "bad" : "" },
    { label: "Low stock", value: s.low_stock, filter: "low", cls: s.low_stock ? "warn" : "" },
    { label: `Expired / expiring in ${s.expiry_warning_days}d`, value: s.expired + s.expiring_soon, filter: "expiring", cls: s.expired ? "bad" : s.expiring_soon ? "warn" : "" },
  ];
  if (s.stock_value !== undefined) tiles.push({ label: "Stock value", value: fmtMoney(s.stock_value, 0), filter: null });
  $("#summary").innerHTML = tiles
    .map((t) => `<button class="tile ${t.cls || ""}" ${t.filter === null ? "disabled" : `data-filter="${t.filter}"`}><span class="value">${esc(t.value)}</span><span class="label">${esc(t.label)}</span></button>`)
    .join("");
  $$("#summary .tile[data-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      stock.filters.status = b.dataset.filter;
      $("#filter-status").value = b.dataset.filter;
      renderItems();
    })
  );
}

const stockCategories = () => [...new Set(stock.items.map((i) => i.cat))].sort((a, b) => a.localeCompare(b));

function renderCategories() {
  const cats = stockCategories();
  if (!cats.includes(stock.filters.cat)) stock.filters.cat = "";
  $("#filter-cat").innerHTML = options(cats, stock.filters.cat, { blank: "All categories" });
}

function renderItems() {
  const { q: rawQ, cat, status } = stock.filters;
  const q = rawQ.trim().toLowerCase();
  const rows = stock.items.filter((item) => {
    if (cat && item.cat !== cat) return false;
    if (q && !`${item.name} ${item.cat} ${item.sku || ""} ${item.location || ""}`.toLowerCase().includes(q)) return false;
    if (status) {
      const keys = itemStatus(item).map((f) => f.key);
      if (status === "attention" ? keys.includes("ok") : !keys.includes(status)) return false;
    }
    return true;
  });
  const showValue = can("costs.view");
  const cols = showValue ? 7 : 6;
  let html = "";
  let lastCat = null;
  for (const item of rows) {
    if (item.cat !== lastCat) {
      html += `<tr class="group"><td colspan="${cols}">${esc(item.cat)}</td></tr>`;
      lastCat = item.cat;
    }
    const flags = itemStatus(item);
    const sub = [item.sku, item.location, item.supplier_name].filter(Boolean).join(" · ");
    html += `<tr data-id="${item.id}">
      <td>${can("items.edit") ? `<button class="link item-name" data-act="edit">${esc(item.name)}</button>` : `<span class="item-name">${esc(item.name)}</span>`}
        ${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</td>
      <td class="num">${fmtNum(item.qty)} <span class="unit">${esc(item.unit)}</span></td>
      <td class="num hide-sm">${fmtNum(item.min)}</td>
      ${showValue ? `<td class="num hide-sm">${item.avg_cost ? fmtMoney(item.qty * item.avg_cost) : '<span class="muted" title="No cost entered">—</span>'}</td>` : ""}
      <td class="hide-sm">${item.exp ? fmtDate(item.exp) : '<span class="muted">—</span>'}</td>
      <td>${flags.map((f) => badge(f.text, f.cls)).join(" ")}</td>
      <td class="actions-col"><div class="actions">
        ${
          stock.filters.archived
            ? `<button class="btn small" data-act="restore">Restore</button>`
            : `<button class="btn icon" data-act="out" title="Use / remove stock" aria-label="Remove stock">−</button>
               <button class="btn icon" data-act="in" title="Add stock" aria-label="Add stock">+</button>
               <button class="btn small ghost hide-sm" data-act="history" title="History">⋯</button>`
        }
      </div></td>
    </tr>`;
  }
  $("#items-body").innerHTML = html;
  $("#items-empty").hidden = rows.length > 0;
  $("#items-empty").textContent = stock.items.length ? "No items match." : "No items yet.";
}

// ----- stock in / out -----

function openAdjustDialog(item, direction) {
  const inReasons = [["in", "Stock in"], ["return", "Returned to store"]];
  const outReasons = [["out", "Used / sold"], ["issue", "Issued to department"], ["staff_meal", "Staff meal"], ["sampling", "Sampling"], ["event", "Event"], ["cleaning", "Cleaning / operational use"]];
  const wasteReasons = (state.meta.waste_reasons || ["waste"]).map((r) => [r, REASON_LABELS[r] || label(r)]);
  const isIn = direction === "in";
  openDialog({
    title: item.name,
    body: `<p class="muted">In stock: <strong>${fmtNum(item.qty)} ${esc(item.unit)}</strong></p>
      <div class="segmented" id="adj-kind">
        ${isIn ? `<label><input type="radio" name="kind" value="in" checked /> Stock in</label>` : `
        <label><input type="radio" name="kind" value="out" checked /> Used / issued</label>
        <label><input type="radio" name="kind" value="waste" /> Waste / loss</label>`}
      </div>
      <label>Type <select name="reason">${options(isIn ? inReasons : outReasons)}</select></label>
      <label>Amount (${esc(item.unit)}) <input name="amount" type="number" min="0.01" step="0.01" inputmode="decimal" required /></label>
      <div class="row" ${isIn ? "" : "hidden"} id="in-extra">
        ${can("costs.view") ? `<label>Cost per ${esc(item.unit)} (RM, optional) <input name="unit_cost" type="number" min="0" step="0.0001" placeholder="${item.last_cost ? item.last_cost : ""}" /></label>` : ""}
        <label>Expiry date (optional) <input name="exp" type="date" /></label>
      </div>
      <label id="dept-row" ${isIn ? "hidden" : ""}>Department (optional) <select name="department">${options(state.meta.departments || [], "", { blank: "—" })}</select></label>
      <label>Note ${isIn ? "(optional)" : '<span id="note-req">(optional)</span>'} <input name="note" maxlength="200" placeholder="${isIn ? "e.g. supplier delivery" : "e.g. why"}" /></label>`,
    onSubmit: async (form) => {
      const amount = Number(form.amount.value);
      if (!(amount > 0)) throw new Error("Enter an amount above zero");
      const reason = form.reason.value;
      const isWaste = (state.meta.waste_reasons || []).includes(reason);
      if (isWaste && !form.note.value.trim()) throw new Error("Please add a short note explaining the waste");
      const updated = await api(`/items/${item.id}/adjust`, {
        method: "POST",
        body: {
          change: isIn ? amount : -amount, reason, note: form.note.value, department: form.department?.value || null,
          unit_cost: form.unit_cost?.value || null, exp: form.exp?.value || null,
        },
      });
      toast(`${updated.name}: now ${fmtNum(updated.qty)} ${updated.unit}`);
      loadItems();
    },
  });
  const form = $("#dialog form");
  $$("input[name=kind]", form).forEach((r) =>
    r.addEventListener("change", () => {
      const waste = form.kind.value === "waste";
      form.reason.innerHTML = options(waste ? wasteReasons : outReasons);
      $("#note-req", form).textContent = waste ? "(required)" : "(optional)";
    })
  );
}

// ----- add / edit item -----

function openItemDialog(item = null) {
  const i = item || { cat: stock.filters.cat || "", unit: "pcs", min: 5, qty: 0, item_type: "ingredient", units_per_purchase: 1 };
  const types = (state.meta.item_types || Object.keys(TYPE_LABELS)).map((t) => [t, TYPE_LABELS[t] || label(t)]);
  const actions = [];
  if (item && can("items.delete")) {
    actions.push({
      label: "Archive",
      cls: "ghost danger",
      onClick: async () => {
        if (!(await confirmDialog("Archive item", `Archive "${item.name}"? It will be hidden from the list but its history is kept. You can restore it later.`, { okLabel: "Archive" }))) return false;
        await api(`/items/${item.id}`, { method: "DELETE" });
        toast("Item archived");
        loadItems();
      },
    });
  }
  openDialog({
    title: item ? "Edit item" : "Add item",
    wide: true,
    actions,
    body: `<div class="row"><label>Name <input name="name" required maxlength="120" value="${esc(i.name)}" /></label>
      <label>Category <input name="cat" list="cat-list" required maxlength="60" value="${esc(i.cat)}" /><datalist id="cat-list">${stockCategories().map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label></div>
      <div class="row3">
        <label>Quantity <input name="qty" type="number" min="0" step="0.01" value="${i.qty}" required /></label>
        <label>Unit (how you count it) <input name="unit" value="${esc(i.unit)}" maxlength="20" placeholder="pcs, kg, bottle" /></label>
        <label>Low-stock level <input name="min" type="number" min="0" step="0.01" value="${i.min}" required /></label>
      </div>
      <div class="row3">
        <label>Type <select name="item_type">${options(types, i.item_type)}</select></label>
        <label>SKU / barcode <input name="sku" value="${esc(i.sku || "")}" maxlength="60" /></label>
        <label>Storage location <input name="location" value="${esc(i.location || "")}" maxlength="60" placeholder="e.g. Chiller 1" /></label>
      </div>
      <div class="row3">
        <label>Main supplier <select name="supplier_id">${options(stock.suppliers.filter((s) => s.active !== false), i.supplier_id, { blank: "—" })}</select></label>
        <label>Bought as <input name="purchase_unit" value="${esc(i.purchase_unit || "")}" placeholder="e.g. carton" maxlength="20" /></label>
        <label>${esc(i.unit || "units")} per purchase unit <input name="units_per_purchase" type="number" min="0.001" step="0.001" value="${i.units_per_purchase ?? 1}" /></label>
      </div>
      <div class="row3">
        ${can("costs.view") ? `<label>Cost per unit (RM) <input name="avg_cost" type="number" min="0" step="0.0001" value="${i.avg_cost ?? ""}" /></label>` : ""}
        <label>Reorder qty <input name="reorder_qty" type="number" min="0" step="0.01" value="${i.reorder_qty ?? ""}" /></label>
        <label>Max stock <input name="max_qty" type="number" min="0" step="0.01" value="${i.max_qty ?? ""}" /></label>
      </div>
      <div class="row3">
        <label>Expiry date <input name="exp" type="date" value="${esc(i.exp || "")}" /></label>
        <label>Batch / lot <input name="batch" value="${esc(i.batch || "")}" maxlength="60" /></label>
        <label>Supplier lead time (days) <input name="lead_time_days" type="number" min="0" step="1" value="${i.lead_time_days ?? ""}" /></label>
      </div>
      <label>Notes (allergens, halal docs, storage, handling) <textarea name="notes" rows="2" maxlength="1000">${esc(i.notes || "")}</textarea></label>`,
    onSubmit: async (form) => {
      const body = Object.fromEntries(new FormData(form));
      body.exp = body.exp || null;
      if (item) await api(`/items/${item.id}`, { method: "PUT", body });
      else await api("/items", { method: "POST", body });
      toast(item ? "Item updated" : "Item added");
      loadItems();
    },
  });
}

async function restoreItem(item) {
  await api(`/items/${item.id}/restore`, { method: "POST" });
  toast("Item restored");
  loadItems();
}

// ----- export / import -----

async function exportItems() {
  try {
    const data = await api("/export");
    downloadFile(`stock-backup-${today()}.json`, JSON.stringify(data, null, 2), "application/json");
  } catch (ex) {
    toast(ex.message, true);
  }
}

async function importItems(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const items = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(items)) throw new Error("This file has no items list");
    if (!(await confirmDialog("Import backup", `Import ${items.length} items? Items with the same category and name will be updated.`, { okLabel: "Import" }))) return;
    const result = await api("/import", { method: "POST", body: { items } });
    toast(`Imported: ${result.created} added, ${result.updated} updated`);
    loadItems();
  } catch (ex) {
    toast(ex instanceof SyntaxError ? "That file is not valid JSON" : ex.message, true);
  }
}

// ---------- history ----------

registerView("history", {
  perm: "stock.view",
  title: "Stock history",
  icon: "🕘",
  order: 7,
  nav: true,
  async load(main, [itemId]) {
    const f = { from: "", to: "", reason: "" };
    main.innerHTML = `<div class="page-head"><h1>Stock history</h1><span class="spacer"></span>
        ${itemId ? `<a class="btn ghost" href="#/history">Show all items</a>` : ""}</div>
      <div class="toolbar">
        <label class="inline">From <input type="date" id="h-from" /></label>
        <label class="inline">To <input type="date" id="h-to" /></label>
        <select id="h-reason">${options(Object.entries(REASON_LABELS), "", { blank: "All types" })}</select>
        <span class="spacer"></span><button class="btn ghost" id="h-csv">Download CSV</button>
      </div>
      <div id="h-table"></div>`;
    const cols = [
      ["created_at", "When", "datetime"], ["item_name", "Item"], ["change_html", "Change", "html"], ["qty_after", "After", "num"],
      ["reason", "Type", null, (v) => REASON_LABELS[v] || v], ...(can("costs.view") ? [["value", "Value", "money"]] : []),
      ["department", "Dept"], ["note", "Note"], ["username", "By"],
    ];
    let rows = [];
    const load = async () => {
      const qs = new URLSearchParams({ limit: 1000, ...(itemId ? { item_id: itemId } : {}), ...(f.from ? { from: f.from } : {}), ...(f.to ? { to: f.to } : {}), ...(f.reason ? { reason: f.reason } : {}) });
      rows = await api(`/movements?${qs}`);
      rows.forEach((m) => (m.change_html = `<span class="${m.change > 0 ? "pos" : "neg"}">${m.change > 0 ? "+" : ""}${fmtNum(m.change)}</span>`));
      $("#h-table").innerHTML = tableHtml(cols, rows, { empty: "No stock movements yet." });
    };
    $("#h-from").addEventListener("change", (e) => ((f.from = e.target.value), load()));
    $("#h-to").addEventListener("change", (e) => ((f.to = e.target.value), load()));
    $("#h-reason").addEventListener("change", (e) => ((f.reason = e.target.value), load()));
    $("#h-csv").addEventListener("click", () =>
      downloadFile(`stock-history-${today()}.csv`, toCsv(cols.map((c) => (c[0] === "change_html" ? ["change", "Change"] : c)), rows.map((r) => ({ ...r, reason: REASON_LABELS[r.reason] || r.reason }))))
    );
    await load();
  },
});
