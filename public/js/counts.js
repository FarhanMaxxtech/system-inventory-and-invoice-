"use strict";
// Stock counts (stock takes): create, count (blind), submit, review variances, approve.

const COUNT_STATUS = { open: ["Counting", "warn"], submitted: ["Waiting for approval", "warn"], approved: ["Approved", "ok"], cancelled: ["Cancelled", ""] };

registerView("counts", {
  title: "Stock counts",
  icon: "📋",
  nav: true,
  order: 3,
  perm: "counts.enter",
  async load(main, [id]) {
    if (id) return loadCountSheet(main, Number(id));
    const counts = await api("/counts");
    main.innerHTML = `<div class="page-head"><h1>Stock counts</h1><span class="spacer"></span>
        <button class="btn primary" id="new-count">+ New count</button></div>
      <p class="muted">Count what is physically on the shelf. Differences are posted to stock only after a manager approves them.</p>
      <div id="count-list"></div>`;
    $("#count-list").innerHTML = tableHtml(
      [["name_html", "Count", "html"], ["status_html", "Status", "html"], ["progress", "Counted"], ["created_by", "Started by"], ["created_at", "Started", "datetime"], ["approved_by", "Approved by"]],
      counts.map((c) => ({
        ...c,
        name_html: `<a href="#/counts/${c.id}">${esc(c.name)}</a>`,
        status_html: badge(...COUNT_STATUS[c.status]),
        progress: `${c.counted_lines} / ${c.lines}`,
      })),
      { empty: "No stock counts yet. Start one with “New count”." }
    );
    $("#new-count").addEventListener("click", newCountDialog);
  },
});

async function newCountDialog() {
  const items = await api("/items");
  const cats = [...new Set(items.map((i) => i.cat))].sort();
  const locs = [...new Set(items.map((i) => i.location).filter(Boolean))].sort();
  openDialog({
    title: "New stock count",
    body: `<label>Name (optional) <input name="name" placeholder="e.g. Month-end count" /></label>
      <label>Which items <select name="category">${options(cats, "", { blank: `All items (${items.length})` })}</select></label>
      ${locs.length ? `<label>Storage area <select name="location">${options(locs, "", { blank: "All areas" })}</select></label>` : ""}
      <label class="check"><input type="checkbox" name="blind" checked /> Blind count (counters don't see the expected quantity)</label>`,
    submitLabel: "Start count",
    onSubmit: async (form) => {
      const c = await api("/counts", {
        method: "POST",
        body: { name: form.name.value, category: form.category.value || null, location: form.location?.value || null, blind: form.blind.checked },
      });
      go(`#/counts/${c.id}`);
    },
  });
}

async function loadCountSheet(main, id) {
  const c = await api(`/counts/${id}`);
  const editable = c.status === "open" || (c.status === "submitted" && can("counts.approve"));
  const showExpected = !c.hide_expected;
  const showValue = can("costs.view") && showExpected;
  const limit = c.variance_value_limit || 0;
  const flagged = c.lines.filter((l) => showValue && l.variance_value != null && Math.abs(l.variance_value) >= limit && l.variance !== 0);
  const totalVar = c.lines.reduce((s, l) => s + (l.variance_value || 0), 0);
  main.innerHTML = `<div class="page-head"><a href="#/counts" class="btn ghost small">← Counts</a><h1>${esc(c.name)}</h1>${badge(...COUNT_STATUS[c.status])}</div>
    <p class="muted">${c.blind ? "Blind count. " : ""}Started by ${esc(c.created_by)} ${fmtDateTime(c.created_at)}${c.submitted_by ? ` · submitted by ${esc(c.submitted_by)}` : ""}${c.approved_by ? ` · approved by ${esc(c.approved_by)}` : ""}</p>
    ${showValue && c.status !== "open" ? `<div class="summary"><div class="tile"><span class="value">${fmtMoney(totalVar)}</span><span class="label">Total variance value</span></div>
      <div class="tile ${flagged.length ? "warn" : ""}"><span class="value">${flagged.length}</span><span class="label">Lines over ${fmtMoney(limit, 0)} — check before approving</span></div></div>` : ""}
    <div class="toolbar"><input type="search" id="cs-search" placeholder="Search…" /><span class="spacer"></span>
      ${editable ? `<button class="btn" id="cs-save">Save</button>` : ""}
      ${c.status === "open" ? `<button class="btn primary" id="cs-submit">Submit count</button>` : ""}
      ${(c.status === "submitted" || c.status === "open") && can("counts.approve") ? `<button class="btn primary" id="cs-approve">Approve & post</button>` : ""}
      ${c.status === "open" || c.status === "submitted" ? `<button class="btn ghost danger" id="cs-cancel">Cancel count</button>` : ""}
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Item</th>${showExpected ? `<th class="num">Expected</th>` : ""}<th class="num">Counted</th>
        ${showExpected ? `<th class="num">Variance</th>` : ""}${showValue ? `<th class="num">Value</th>` : ""}<th>Reason / note</th></tr></thead>
      <tbody>${c.lines
        .map((l) => {
          const over = showValue && l.variance && Math.abs(l.variance_value || 0) >= limit;
          return `<tr data-id="${l.id}" data-search="${esc((l.item_name + " " + l.cat).toLowerCase())}" class="${over ? "flag" : ""}">
          <td><strong>${esc(l.item_name)}</strong><div class="sub">${esc(l.cat || "")} · ${esc(l.unit || "")}</div></td>
          ${showExpected ? `<td class="num">${fmtNum(l.expected)}</td>` : ""}
          <td class="num">${editable ? `<input class="qty-input" type="number" min="0" step="0.01" inputmode="decimal" name="counted" value="${l.counted ?? ""}" />` : fmtNum(l.counted)}</td>
          ${showExpected ? `<td class="num ${l.variance > 0 ? "pos" : l.variance < 0 ? "neg" : ""}">${l.variance == null ? "" : (l.variance > 0 ? "+" : "") + fmtNum(l.variance)}</td>` : ""}
          ${showValue ? `<td class="num">${l.variance_value ? fmtMoney(l.variance_value) : ""}</td>` : ""}
          <td>${editable ? `<input name="reason" value="${esc(l.reason || "")}" placeholder="${over ? "Reason needed" : ""}" maxlength="200" />` : esc(l.reason || "")}</td>
        </tr>`;
        })
        .join("")}</tbody></table></div>`;

  $("#cs-search").addEventListener("input", (e) => {
    const q = e.target.value.toLowerCase();
    $$("tbody tr", main).forEach((tr) => (tr.hidden = q && !tr.dataset.search.includes(q)));
  });
  const collect = () =>
    $$("tbody tr", main).map((tr) => ({ id: Number(tr.dataset.id), counted: $("[name=counted]", tr)?.value ?? null, reason: $("[name=reason]", tr)?.value ?? null }));
  // Each button is one request: the latest numbers travel with Submit and Approve.
  $("#cs-save")?.addEventListener("click", (e) =>
    busy(e.currentTarget, async () => {
      await api(`/counts/${id}`, { method: "PUT", body: { lines: collect() } });
      toast("Saved");
    }).catch((err) => toast(err.message, true))
  );
  $("#cs-submit")?.addEventListener("click", (e) =>
    busy(e.currentTarget, async () => {
      await api(`/counts/${id}/submit`, { method: "POST", body: { lines: collect() } });
      toast("Count submitted for approval");
      await loadCountSheet(main, id);
    }).catch((err) => toast(err.message, true))
  );
  $("#cs-approve")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const lines = editable ? collect() : undefined;
    if (!(await confirmDialog("Approve count", "Post all differences to stock? Each one is written to the stock history.", { okLabel: "Approve & post" }))) return;
    await busy(btn, async () => {
      const r = await api(`/counts/${id}/approve`, { method: "POST", body: { lines } });
      toast(`Approved: ${r.adjusted} item(s) adjusted`);
      await loadCountSheet(main, id);
    }).catch((err) => toast(err.message, true));
  });
  $("#cs-cancel")?.addEventListener("click", async () => {
    if (!(await confirmDialog("Cancel count", "Cancel this count? Nothing will be posted.", { okLabel: "Cancel count" }))) return;
    await api(`/counts/${id}/cancel`, { method: "POST" });
    go("#/counts");
  });
}
