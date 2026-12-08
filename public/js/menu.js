"use strict";
// Menu & recipes: menu items with their recipe cost, food cost %, margin and suggested price;
// prep items (sauces, syrups, cooked toppings) with their own recipes and "make a batch".

const menuTab = { tab: "menu" };

registerView("menu", {
  title: "Menu & recipes",
  icon: "🍽️",
  nav: true,
  order: 5,
  // Hidden (Goda, Dec 2026): recipes are not used. Menu, recipe and prep data stay in the database.
  perm: () => false,
  async load(main, [kind, id]) {
    if (kind === "item" && id) return recipePage(main, "menu", Number(id));
    if (kind === "prep" && id) return recipePage(main, "prep", Number(id));
    if (["menu", "prep"].includes(kind)) menuTab.tab = kind;
    return menuHome(main);
  },
});

const pct = (n) => (n == null ? "" : `${fmtNum(n)}%`);

async function menuHome(main) {
  const tabs = [["menu", "Menu items"], ["prep", "Prep items"]];
  const edit = can("menu.edit");
  main.innerHTML = `<div class="page-head"><h1>Menu &amp; recipes</h1><span class="spacer"></span>
      ${edit && menuTab.tab === "menu" ? `<button class="btn" id="new-cat">+ Category</button><button class="btn primary" id="new-menu">+ Menu item</button>` : ""}
      ${edit && can("items.edit") && menuTab.tab === "prep" ? `<button class="btn primary" id="new-prep">+ Prep item</button>` : ""}</div>
    <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${menuTab.tab === k ? "active" : ""}" href="#/menu/${k}">${l}</a>`).join("")}</div>
    <div id="m-body"><p class="muted">Loading…</p></div>`;
  const body = $("#m-body");
  if (menuTab.tab === "prep") return prepTab(body);

  const data = await api("/menu");
  const costs = can("costs.view");
  $("#new-cat")?.addEventListener("click", () => categoryDialog(data.categories));
  $("#new-menu")?.addEventListener("click", () => menuItemDialog(null, data.categories));
  const rows = data.items.map((m) => {
    const flags = [];
    if (!m.available) flags.push(badge("Not available"));
    if (m.seasonal) flags.push(badge("Seasonal"));
    if (costs && !m.has_recipe) flags.push(badge("No recipe", "warn"));
    const noCost = costs && m.has_recipe && !(m.cost > 0);
    if (noCost) flags.push(badge("Ingredient costs not set", "warn"));
    if (m.over_target) flags.push(badge("Above target cost", "bad"));
    if (m.price_rise) flags.push(badge("Ingredient prices went up", "warn"));
    return {
      ...m,
      link: `<a href="#/menu/item/${m.id}">${esc(m.name)}</a>${m.description ? `<div class="sub">${esc(m.description)}</div>` : ""}`,
      flags: flags.join(" "),
      cost_pct_txt: noCost ? "" : pct(m.cost_pct),
      recommended_price: noCost ? null : m.recommended_price,
    };
  });
  const cols = [["category", "Category"], ["link", "Item", "html"], ["price", "Price", "money"]];
  if (costs) cols.push(["cost", "Cost", "money"], ["cost_pct_txt", "Food cost %", "numhtml"], ["margin", "Margin", "money"], ["recommended_price", "Suggested price", "money"]);
  cols.push(["flags", "", "html"]);
  body.innerHTML = `${
    costs
      ? `<p class="muted">Cost comes from each item's recipe and the average price you paid for the ingredients. Suggested price keeps food cost at your target of ${fmtNum(data.target_food_cost_pct)}% (change it in Settings).</p>`
      : ""
  }${tableHtml(cols, rows, { empty: edit ? "No menu items yet. Add a category, then your first menu item." : "No menu items yet." })}
    ${edit && data.categories.length ? `<h2 class="section">Categories</h2><div class="chips">${data.categories
      .map((c) => `<button class="chip" data-cat="${c.id}">${esc(c.name)}${c.active ? "" : " (hidden)"}</button>`)
      .join("")}</div>` : ""}`;
  $$("[data-cat]", body).forEach((b) =>
    b.addEventListener("click", () => categoryDialog(data.categories, data.categories.find((c) => c.id === Number(b.dataset.cat))))
  );
}

function categoryDialog(categories, cat = null) {
  openDialog({
    title: cat ? "Edit category" : "New menu category",
    body: `<label>Name <input name="name" required value="${esc(cat?.name || "")}" /></label>
      <label>Order in list <input name="sort" type="number" step="1" value="${cat?.sort ?? categories.length + 1}" /></label>
      ${cat ? `<label class="check"><input type="checkbox" name="active" ${cat.active ? "checked" : ""} /> In use</label>` : ""}`,
    onSubmit: async (f) => {
      const body = { name: f.name.value, sort: f.sort.value };
      if (cat) body.active = f.active.checked;
      await api(cat ? `/menu/categories/${cat.id}` : "/menu/categories", { method: cat ? "PUT" : "POST", body });
      toast("Saved");
      route();
    },
  });
}

function menuItemDialog(item, categories) {
  openDialog({
    title: item ? "Edit menu item" : "New menu item",
    body: `<label>Name <input name="name" required value="${esc(item?.name || "")}" /></label>
      <div class="row">
        <label>Category <select name="category_id">${options(categories.map((c) => [c.id, c.name]), item?.category_id, { blank: "—" })}</select></label>
        <label>Selling price (RM) <input name="price" type="number" min="0" step="0.01" required value="${item?.price ?? ""}" /></label>
      </div>
      <label>Description <input name="description" value="${esc(item?.description || "")}" /></label>
      <div class="row">
        <label>Code / SKU <input name="sku" value="${esc(item?.sku || "")}" /></label>
        <label>Order in list <input name="sort" type="number" step="1" value="${item?.sort ?? 0}" /></label>
      </div>
      <label class="check"><input type="checkbox" name="available" ${item?.available === false ? "" : "checked"} /> Available to sell</label>
      <label class="check"><input type="checkbox" name="seasonal" ${item?.seasonal ? "checked" : ""} /> Seasonal / limited</label>`,
    actions: item
      ? [{ label: "Remove from menu", cls: "danger", onClick: async () => {
          if (!(await confirmDialog("Remove menu item", `Remove "${item.name}" from the menu? Its recipe history is kept.`, { okLabel: "Remove" }))) return false;
          await api(`/menu/items/${item.id}`, { method: "PUT", body: { active: false } });
          toast("Removed");
          go("#/menu/menu");
        } }]
      : [],
    onSubmit: async (f) => {
      const body = {
        name: f.name.value, category_id: f.category_id.value || null, price: f.price.value, description: f.description.value,
        sku: f.sku.value, sort: f.sort.value, available: f.available.checked, seasonal: f.seasonal.checked,
      };
      const saved = await api(item ? `/menu/items/${item.id}` : "/menu/items", { method: item ? "PUT" : "POST", body });
      toast("Saved");
      if (item) route();
      else go(`#/menu/item/${saved.id}`);
    },
  });
}

async function prepTab(body) {
  const items = (await api("/items")).filter((i) => i.item_type === "prep");
  $("#new-prep")?.addEventListener("click", newPrepDialog);
  const costs = can("costs.view");
  const cols = [["link", "Prep item", "html"], ["cat", "Category"], ["stock", "In stock", "num"]];
  if (costs) cols.push(["avg_cost", "Cost per unit", "money"]);
  body.innerHTML = `<p class="muted">Prep items are things you make in the kitchen from other stock, like syrups, sauces or cooked toppings. Give each one a recipe, then use "Make a batch" to take the ingredients out of stock and add the finished prep to stock.</p>
    ${tableHtml(
      cols,
      items.map((i) => ({ ...i, link: `<a href="#/menu/prep/${i.id}">${esc(i.name)}</a>`, stock: `${fmtNum(i.qty)} ${esc(i.unit)}` })),
      { empty: "No prep items yet." }
    )}`;
}

function newPrepDialog() {
  openDialog({
    title: "New prep item",
    body: `<label>Name <input name="name" required placeholder="e.g. Pandan syrup" /></label>
      <div class="row">
        <label>Unit <input name="unit" required value="ml" /></label>
        <label>Category <input name="cat" value="Prep" /></label>
      </div>
      <label>Low-stock level <input name="min" type="number" min="0" step="any" value="0" /></label>`,
    onSubmit: async (f) => {
      const it = await api("/items", { method: "POST", body: { name: f.name.value, unit: f.unit.value, cat: f.cat.value || "Prep", min: f.min.value || 0, item_type: "prep" } });
      toast("Prep item added. Now add its recipe.");
      go(`#/menu/prep/${it.id}`);
    },
  });
}

async function recipePage(main, kind, id) {
  const costs = can("costs.view");
  const edit = can("menu.edit");
  const [rec, menu, items] = await Promise.all([
    api(`/recipes/${kind}/${id}`),
    kind === "menu" ? api("/menu?all=1") : null,
    api("/items"),
  ]);
  const subject = kind === "menu" ? menu.items.find((m) => m.id === id) : items.find((i) => i.id === id);
  if (!subject) {
    main.innerHTML = `<p>Not found. <a href="#/menu">Back to menu</a></p>`;
    return;
  }
  const r = rec.current;
  const unit = kind === "prep" ? subject.unit : "serving";
  let summary = "";
  if (kind === "menu") {
    const bits = [`Price ${fmtMoney(subject.price)}`];
    if (costs && subject.has_recipe && !(subject.cost > 0)) {
      bits.push("cost not known yet: set the cost of its ingredients on the Stock page or approve an invoice for them");
    } else if (costs && subject.has_recipe) {
      bits.push(`cost ${fmtMoney(subject.cost)}`, `food cost ${pct(subject.cost_pct)}`, `margin ${fmtMoney(subject.margin)}`, `suggested price ${fmtMoney(subject.recommended_price)}`);
    }
    summary = `<p>${bits.join(" · ")} ${subject.over_target ? badge("Above target cost", "bad") : ""} ${subject.price_rise ? badge("Ingredient prices went up", "warn") : ""}</p>`;
  } else {
    summary = `<p>In stock: <strong>${fmtNum(subject.qty)} ${esc(subject.unit)}</strong>${costs ? ` · cost per ${esc(subject.unit)} ${fmtMoney(subject.avg_cost, 4)}` : ""}</p>`;
  }
  const lineCols = [["item_name", "Ingredient"], ["qty_txt", "Quantity", "numhtml"], ["waste_txt", "Waste %", "numhtml"], ["gross_txt", "Used incl. waste", "numhtml"]];
  if (costs) lineCols.push(["cost", "Cost", "money"]);
  lineCols.push(["note", "Note"]);
  main.innerHTML = `<div class="page-head"><h1>${esc(subject.name)}</h1><span class="spacer"></span>
      <a class="btn ghost" href="#/menu/${kind === "menu" ? "menu" : "prep"}">← Back</a>
      ${edit && kind === "menu" ? `<button class="btn" id="edit-item">Edit item</button>` : ""}
      ${kind === "prep" && r && can("prep.produce") ? `<button class="btn" id="make-batch">Make a batch</button>` : ""}
      ${edit ? `<button class="btn primary" id="edit-recipe">${r ? "Change recipe" : "Add recipe"}</button>` : ""}</div>
    ${summary}
    ${
      r
        ? `<h2 class="section">Recipe (version ${r.version}, from ${fmtDate(r.effective_from)})</h2>
      <p class="muted">Makes ${fmtNum(r.yield_qty)} ${esc(unit)}${unit === "serving" && Number(r.yield_qty) !== 1 ? "s" : ""}${r.portion_note ? ` · ${esc(r.portion_note)}` : ""}${
            costs ? ` · batch cost ${fmtMoney(r.batch_cost)} · cost per ${esc(unit)} ${fmtMoney(r.unit_cost, 4)}` : ""
          }</p>
      ${tableHtml(
        lineCols,
        r.lines.map((l) => ({
          ...l,
          qty_txt: `${fmtNum(l.qty)} ${esc(l.unit)}`,
          waste_txt: l.waste_pct ? pct(l.waste_pct) : "",
          gross_txt: `${fmtNum(l.gross_qty)} ${esc(l.unit)}`,
        })),
        costs ? { totals: { cost: r.batch_cost } } : {}
      )}
      ${r.method ? `<h2 class="section">Method</h2><div class="card"><p style="white-space:pre-wrap">${esc(r.method)}</p></div>` : ""}`
        : `<div class="card"><p>No recipe yet.${edit ? " Add one to see what this costs to make." : ""}</p></div>`
    }
    ${rec.versions.length > 1 ? `<h2 class="section">Recipe history</h2>${tableHtml(
      [["version", "Version", "num"], ["effective_from", "From", "date"], ["yield_qty", "Makes", "num"], ["created_by", "Saved by"], ["created_at", "Saved", "date"]],
      rec.versions
    )}` : ""}
    ${kind === "prep" ? `<div id="used-in"></div>` : ""}`;

  $("#edit-item")?.addEventListener("click", () => menuItemDialog(subject, menu.categories));
  $("#edit-recipe")?.addEventListener("click", () => recipeEditor(kind, id, r, items, unit));
  $("#make-batch")?.addEventListener("click", () => makeBatchDialog(subject, r));
  if (kind === "prep") {
    const used = await api(`/items/${id}/used-in`);
    if (used.length)
      $("#used-in").innerHTML = `<h2 class="section">Used in</h2>${tableHtml(
        [["link", "Recipe", "html"], ["qty", "Quantity", "num"]],
        used.map((u) => ({ ...u, link: `<a href="#/menu/${u.menu_item_id ? "item/" + u.menu_item_id : "prep/" + u.prep_item_id}">${esc(u.name)}</a>` }))
      )}`;
  }
}

function recipeEditor(kind, id, current, items, unit) {
  const choices = items.filter((i) => !(kind === "prep" && i.id === id));
  const itemOptions = (sel) => options(choices.map((i) => [i.id, `${i.name} (${i.unit})`]), sel, { blank: "Choose ingredient…" });
  const lineRow = (l = {}) => `<tr class="rl">
      <td><select name="item">${itemOptions(l.item_id)}</select></td>
      <td><input name="qty" type="number" min="0" step="any" value="${l.qty ?? ""}" style="width:7em" /></td>
      <td><input name="waste" type="number" min="0" max="99" step="any" value="${l.waste_pct || ""}" placeholder="0" style="width:5em" /></td>
      <td><input name="note" value="${esc(l.note || "")}" style="width:12em" /></td>
      <td><button type="button" class="btn ghost small" data-del>✕</button></td></tr>`;
  const lines = current?.lines?.length ? current.lines : [{}, {}, {}];
  const form = openDialog({
    title: current ? "Change recipe" : "Add recipe",
    wide: true,
    submitLabel: "Save as new version",
    body: `<p class="muted">Quantities are in each ingredient's stock unit. Waste % allows for trimming, spills or cooking loss. Saving keeps the old version in the history.</p>
      <div class="table-wrap"><table><thead><tr><th>Ingredient</th><th>Quantity</th><th>Waste %</th><th>Note</th><th></th></tr></thead>
      <tbody id="rl-body">${lines.map(lineRow).join("")}</tbody></table></div>
      <button type="button" class="btn ghost" id="rl-add">+ Add ingredient</button>
      <div class="row">
        <label>This recipe makes (in ${esc(unit)}) <input name="yield_qty" type="number" min="0" step="any" value="${current?.yield_qty ?? 1}" /></label>
        <label>Starts from <input name="effective_from" type="date" value="${today()}" /></label>
      </div>
      <label>Portion / serving note <input name="portion_note" value="${esc(current?.portion_note || "")}" placeholder="e.g. 16oz cup, 1 scoop" /></label>
      <label>Method <textarea name="method" rows="4">${esc(current?.method || "")}</textarea></label>`,
    onSubmit: async (f) => {
      const body = {
        yield_qty: f.yield_qty.value,
        effective_from: f.effective_from.value,
        portion_note: f.portion_note.value,
        method: f.method.value,
        lines: $$("tr.rl", f).map((tr) => ({
          item_id: $("[name=item]", tr).value,
          qty: $("[name=qty]", tr).value,
          waste_pct: $("[name=waste]", tr).value || 0,
          note: $("[name=note]", tr).value,
        })).filter((l) => l.item_id),
      };
      await api(`/recipes/${kind}/${id}`, { method: "POST", body });
      toast("Recipe saved");
      route();
    },
  });
  const wire = (root) => $$("[data-del]", root).forEach((b) => (b.onclick = () => b.closest("tr").remove()));
  wire(form);
  $("#rl-add", form).addEventListener("click", () => {
    $("#rl-body", form).insertAdjacentHTML("beforeend", lineRow());
    wire(form);
  });
}

function makeBatchDialog(item, r) {
  const need = r.lines.map((l) => `<li>${esc(l.item_name)}: ${fmtNum(l.gross_qty)} ${esc(l.unit)} per batch (in stock ${fmtNum(l.in_stock)})</li>`).join("");
  openDialog({
    title: `Make ${item.name}`,
    body: `<p>One batch makes ${fmtNum(r.yield_qty)} ${esc(item.unit)} and uses:</p><ul>${need}</ul>
      <div class="row">
        <label>How many batches <input name="batches" type="number" min="0" step="any" value="1" required /></label>
        <label>Use by (optional) <input name="exp" type="date" /></label>
      </div>
      <label>Note <input name="note" /></label>`,
    submitLabel: "Make batch",
    onSubmit: async (f) => {
      await api(`/prep/${item.id}/produce`, { method: "POST", body: { batches: f.batches.value, exp: f.exp.value || undefined, note: f.note.value } });
      toast("Batch made. Stock updated.");
      route();
    },
  });
}
