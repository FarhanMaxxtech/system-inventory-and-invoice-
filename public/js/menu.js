"use strict";
// Menu & recipes: menu items with their recipe cost, food cost %, margin and suggested price;
// prep items (sauces, syrups, cooked toppings) with their own recipes and "make a batch".

const menuTab = { tab: "menu" };

registerView("menu", {
  title: "Recipes",
  icon: "🍽️",
  nav: true,
  order: 5,
  perm: "menu.view",
  async load(main, [kind, id]) {
    if (kind === "item" && id) return recipePage(main, "menu", Number(id));
    if (kind === "prep" && id) return recipePage(main, "prep", Number(id));
    if (["menu", "prep", "prices"].includes(kind)) menuTab.tab = kind;
    return menuHome(main);
  },
});

const noPriceText = (names) => `No price: ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2} more` : ""}`;
const pct = (n) => (n == null ? "" : `${fmtNum(n)}%`);

async function menuHome(main) {
  const edit = can("menu.edit");
  const tabs = [["menu", "Menu items"], ["prep", "Prep items"]];
  if (edit && can("costs.view")) tabs.push(["prices", "Ingredient prices"]);
  if (!tabs.some(([k]) => k === menuTab.tab)) menuTab.tab = "menu";
  main.innerHTML = `<div class="page-head"><h1>Recipes</h1><span class="spacer"></span>
      ${edit && menuTab.tab === "menu" ? `<button class="btn" id="new-cat">+ Category</button><button class="btn primary" id="new-menu">+ Menu item</button>` : ""}
      ${edit && can("items.edit") && menuTab.tab === "prep" ? `<button class="btn primary" id="new-prep">+ Prep item</button>` : ""}</div>
    <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${menuTab.tab === k ? "active" : ""}" href="#/menu/${k}">${l}</a>`).join("")}</div>
    <div id="m-body"><p class="muted">Loading…</p></div>`;
  const body = $("#m-body");
  if (menuTab.tab === "prep") return prepTab(body);
  if (menuTab.tab === "prices") return pricesTab(body);

  const data = await api("/menu");
  const costs = can("costs.view");
  $("#new-cat")?.addEventListener("click", () => categoryDialog(data.categories));
  $("#new-menu")?.addEventListener("click", () => menuItemDialog(null, data.categories));
  const rows = data.items.map((m) => {
    const flags = [];
    if (!m.available) flags.push(badge("Not available"));
    if (m.seasonal) flags.push(badge("Seasonal"));
    if (costs && !m.has_recipe) flags.push(badge("No recipe", "warn"));
    if (costs && m.missing_prices.length) flags.push(badge(noPriceText(m.missing_prices), "warn"));
    if (m.over_target) flags.push(badge("Above target cost", "bad"));
    if (m.price_rise) flags.push(badge("Ingredient prices went up", "warn"));
    return {
      ...m,
      link: `<a href="#/menu/item/${m.id}">${esc(m.name)}</a>${m.description ? `<div class="sub">${esc(m.description)}</div>` : ""}`,
      flags: flags.join(" "),
      cost_pct_txt: pct(m.cost_pct),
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

// ---------- ingredients: price and contents of one stock unit ----------

const RECIPE_UNITS = ["g", "ml", "pcs"];

/** "Thai Tea Mix 1kg" -> 1000 g, "Fresh Milk 1L" -> 1000 ml, "Toast (4pcs)" -> 4 pcs. Cups and paperware are left alone. */
function guessContents(item) {
  if (item.item_type === "prep" || /plastic|paper|packag/i.test(item.cat)) return null;
  const counted = item.unit.trim().toLowerCase();
  if (counted === "kg") return { contents: 1000, unit: "g" };
  if (counted === "l" || counted === "litre") return { contents: 1000, unit: "ml" };
  if (["g", "ml"].includes(counted)) return null;
  const m = item.name.match(/(\d+(?:\.\d+)?)\s*(kg|g|l|ml|pcs)\b/i);
  if (!m) return null;
  const u = m[2].toLowerCase();
  const big = u === "kg" || u === "l";
  return { contents: Number(m[1]) * (big ? 1000 : 1), unit: { kg: "g", l: "ml" }[u] || u };
}

/** What the person sees for an ingredient before typing: saved values, or a guess from the name. */
function ingredientSetup(item) {
  const guess = item.recipe_per_unit ? null : guessContents(item);
  return {
    price: item.avg_cost > 0 ? item.avg_cost : "",
    contents: item.recipe_per_unit ?? guess?.contents ?? "",
    unit: item.recipe_unit || guess?.unit || "g",
    guessed: !!guess,
  };
}

/** The part of a setup that differs from what is saved, ready to send; null when nothing changed. */
function setupChanges(item, s) {
  const out = { id: item.id };
  if (item.item_type !== "prep" && s.price !== "" && Number(s.price) !== Number(item.avg_cost)) out.price = s.price;
  const contents = Number(s.contents) || null;
  if (contents !== (item.recipe_per_unit ?? null) || (contents && s.unit !== item.recipe_unit)) {
    out.recipe_per_unit = contents;
    out.recipe_unit = contents ? s.unit : null;
  }
  return Object.keys(out).length > 1 ? out : null;
}

const perUnitText = (price, contents, unit) => (Number(price) > 0 && Number(contents) > 0 ? `${fmtMoney(price / contents, 4)} per ${unit}` : "");

async function pricesTab(body) {
  const items = (await api("/recipes/ingredients")).filter((i) => i.item_type !== "prep");
  const setups = new Map(items.map((i) => [i.id, ingredientSetup(i)]));
  const noPrice = items.filter((i) => !(i.avg_cost > 0)).length;
  const row = (i) => {
    const s = setups.get(i.id);
    return `<tr data-id="${i.id}" data-name="${esc(`${i.name} ${i.cat}`.toLowerCase())}" ${i.avg_cost > 0 ? "" : "data-noprice"}>
      <td><span class="item-name">${esc(i.name)}</span><div class="sub">${esc(i.cat)}</div></td>
      <td><span class="ing-field">RM <input name="price" aria-label="Price of 1 ${esc(i.unit)} of ${esc(i.name)}" type="number" min="0" step="any" value="${s.price}" /> <span class="unit">per ${esc(i.unit)}</span></span></td>
      <td><span class="ing-field"><span class="unit">1 ${esc(i.unit)} =</span> <input name="contents" aria-label="How much is in 1 ${esc(i.unit)} of ${esc(i.name)}" type="number" min="0" step="any" value="${s.contents}" /><select name="unit" aria-label="Measured in">${options(RECIPE_UNITS, s.unit)}</select></span></td>
      <td class="num muted" data-per>${perUnitText(s.price, s.contents, s.unit)}</td></tr>`;
  };
  body.innerHTML = `<p class="muted">Fill in what you pay for one of each item and how much is inside it, for example RM 30 for a pack with 1000 g. Recipes can then use grams or ml. Sizes found in the item's name are already filled in, so please check them. Leave the size empty if recipes use whole pieces.</p>
    <div class="toolbar"><input id="ing-search" type="search" placeholder="Search items" aria-label="Search items" />
      <label class="check"><input type="checkbox" id="ing-missing" /> Only items without a price (${noPrice})</label></div>
    <form id="ing-form"><div class="table-wrap"><table class="ing-table"><thead><tr><th>Stock item</th><th>Price</th><th>What's inside one</th><th class="num">Works out to</th></tr></thead>
      <tbody>${items.map(row).join("")}</tbody></table></div>
      <div class="save-bar"><p class="error" hidden></p><span class="spacer"></span><button class="btn primary">Save prices</button></div></form>`;
  const form = $("#ing-form");
  const filter = () => {
    const q = $("#ing-search").value.trim().toLowerCase();
    const only = $("#ing-missing").checked;
    $$("tbody tr", form).forEach((tr) => (tr.hidden = !tr.dataset.name.includes(q) || (only && !("noprice" in tr.dataset))));
  };
  $("#ing-search").addEventListener("input", filter);
  $("#ing-missing").addEventListener("change", filter);
  form.addEventListener("input", (e) => {
    const tr = e.target.closest("tr");
    const s = setups.get(Number(tr.dataset.id));
    s[e.target.name] = e.target.value;
    $("[data-per]", tr).textContent = perUnitText(s.price, s.contents, s.unit);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const done = markBusy($("button.primary", form));
    try {
      const changes = items.map((i) => setupChanges(i, setups.get(i.id))).filter(Boolean);
      const r = await api("/recipes/ingredients", { method: "PUT", body: { items: changes } });
      toast(r.updated ? `Saved ${r.updated} item${r.updated === 1 ? "" : "s"}` : "Nothing to save");
      if (r.updated) route();
    } catch (ex) {
      showFormError(form, ex.message);
    } finally {
      done();
    }
  });
}

async function recipePage(main, kind, id) {
  const costs = can("costs.view");
  const edit = can("menu.edit");
  const [rec, menu, items, ingredients] = await Promise.all([
    api(`/recipes/${kind}/${id}`),
    kind === "menu" ? api("/menu?all=1") : null,
    api("/items"),
    edit ? api("/recipes/ingredients") : null,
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
    if (costs && subject.missing_prices.length) {
      bits.push(`cost not complete: no price yet for ${esc(subject.missing_prices.join(", "))}`);
    } else if (costs && subject.has_recipe) {
      bits.push(`cost ${fmtMoney(subject.cost)}`, `food cost ${pct(subject.cost_pct)}`, `margin ${fmtMoney(subject.margin)}`, `suggested price ${fmtMoney(subject.recommended_price)}`);
    }
    summary = `<p>${bits.join(" · ")} ${subject.over_target ? badge("Above target cost", "bad") : ""} ${subject.price_rise ? badge("Ingredient prices went up", "warn") : ""}</p>`;
  } else {
    summary = `<p>In stock: <strong>${fmtNum(subject.qty)} ${esc(subject.unit)}</strong>${costs && subject.avg_cost > 0 ? ` · cost per ${esc(subject.unit)} ${fmtMoney(subject.avg_cost, 4)}` : ""}</p>`;
  }
  const lineCols = [["item_name", "Ingredient"], ["qty_txt", "Quantity", "numhtml"], ["waste_txt", "Waste %", "numhtml"], ["gross_txt", "Used incl. waste", "numhtml"]];
  if (costs) lineCols.push(["cost_txt", "Cost", "numhtml"]);
  lineCols.push(["note", "Note"]);
  main.innerHTML = `<div class="page-head"><h2>${esc(subject.name)}</h2><span class="spacer"></span>
      <a class="btn ghost" href="#/menu/${kind === "menu" ? "menu" : "prep"}">← Back</a>
      ${edit && kind === "menu" ? `<button class="btn" id="edit-item">Edit item</button>` : ""}
      ${kind === "prep" && r && can("prep.produce") ? `<button class="btn" id="make-batch">Make a batch</button>` : ""}
      ${edit ? `<button class="btn primary" id="edit-recipe">${r ? "Change recipe" : "Add recipe"}</button>` : ""}</div>
    ${summary}
    ${
      r
        ? `<h2 class="section">Recipe (version ${r.version}, from ${fmtDate(r.effective_from)})</h2>
      <p class="muted">Makes ${fmtNum(r.yield_qty)} ${esc(unit)}${unit === "serving" && Number(r.yield_qty) !== 1 ? "s" : ""}${r.portion_note ? ` · ${esc(r.portion_note)}` : ""}${
            costs && !r.missing.length && Number(r.yield_qty) !== 1 ? ` · batch cost ${fmtMoney(r.batch_cost)} · cost per ${esc(unit)} ${fmtMoney(r.unit_cost, unit === "serving" ? 2 : 4)}` : ""
          }</p>
      ${tableHtml(
        lineCols,
        r.lines.map((l) => ({
          ...l,
          qty_txt: `${fmtNum(l.qty)} ${esc(l.unit)}`,
          waste_txt: l.waste_pct ? pct(l.waste_pct) : "",
          cost_txt: costs ? (l.no_price ? badge("No price", "warn") : fmtMoney(l.cost, l.cost > 0 && l.cost < 0.1 ? 4 : 2)) : "",
          gross_txt: `${fmtNum(l.gross_qty)} ${esc(l.unit)}`,
        }))
      )}
      ${r.method ? `<h2 class="section">Method</h2><div class="card"><p style="white-space:pre-wrap">${esc(r.method)}</p></div>` : ""}`
        : `<div class="card"><p>No recipe yet.${edit ? " Add one to see what this costs to make." : ""}</p></div>`
    }
    ${rec.costs.length ? `<h2 class="section">Cost record</h2>${tableHtml(
      [["recorded_at", "Date", "datetime"], ["cost", "Cost", "money"], ["price", "Price then", "money"], ["pct_txt", "Food cost %", "numhtml"], ["reason", "Why it changed"], ["username", "By"]],
      rec.costs.map((c) => ({ ...c, pct_txt: c.price > 0 ? pct(Math.round((c.cost / c.price) * 1000) / 10) : "" }))
    )}` : ""}
    ${rec.versions.length > 1 ? `<h2 class="section">Recipe history</h2>${tableHtml(
      [["version", "Version", "num"], ["effective_from", "From", "date"], ["yield_qty", "Makes", "num"], ["created_by", "Saved by"], ["created_at", "Saved", "date"]],
      rec.versions
    )}` : ""}
    ${kind === "prep" ? `<div id="used-in"></div>` : ""}`;

  $("#edit-item")?.addEventListener("click", () => menuItemDialog(subject, menu.categories));
  $("#edit-recipe")?.addEventListener("click", () => recipeEditor(kind, id, r, ingredients, unit, kind === "menu" ? subject.price : null));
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

/**
 * Recipe editor: tap items in the stock list to add them, type how much is used, and see the cost add up.
 * An ingredient without a price (or a pack size) can be filled in right on its line.
 */
function recipeEditor(kind, id, current, ingredients, unit, price) {
  const costs = can("costs.view");
  const byId = new Map(ingredients.map((i) => [i.id, i]));
  // An archived item can still be in an old recipe.
  for (const l of current?.lines || []) {
    if (!byId.has(l.item_id)) byId.set(l.item_id, { id: l.item_id, name: l.item_name, cat: "", unit: l.stock_unit, item_type: l.item_type, avg_cost: l.avg_cost, recipe_unit: l.recipe_unit, recipe_per_unit: l.recipe_per_unit, cost: l.avg_cost || null });
  }
  const choices = ingredients.filter((i) => !(kind === "prep" && i.id === id));
  const setups = new Map();
  const setupOf = (item) => setups.get(item.id) || setups.set(item.id, ingredientSetup(item)).get(item.id);
  const lines = (current?.lines || []).map((l) => ({ item: byId.get(l.item_id), qty: l.qty, waste: l.waste_pct || "", note: l.note, measured: l.in_recipe_unit }));

  const form = openDialog({
    title: current ? "Change recipe" : "Add recipe",
    wide: true,
    submitLabel: "Save recipe",
    body: `<div class="pick"><input id="pick-search" type="search" placeholder="Search the stock list, then tap an item to add it" aria-label="Search the stock list" autocomplete="off" />
        <div class="pick-list" id="pick-list"></div></div>
      <div id="rl-body"></div>
      ${costs ? `<div class="recipe-total" id="rl-total" aria-live="polite"></div>` : ""}
      <div class="row">
        <label>This recipe makes (${esc(unit === "serving" ? "servings" : unit)}) <input name="yield_qty" type="number" min="0" step="any" value="${current?.yield_qty ?? 1}" /></label>
        <label>Starts from <input name="effective_from" type="date" value="${today()}" /></label>
      </div>
      <details ${current?.portion_note || current?.method ? "open" : ""}><summary>Serving note and method (optional)</summary>
        <label>Serving note <input name="portion_note" value="${esc(current?.portion_note || "")}" placeholder="e.g. 16oz cup, 1 scoop" /></label>
        <label>Method <textarea name="method" rows="4">${esc(current?.method || "")}</textarea></label></details>`,
    onSubmit: async (f) => {
      if (!lines.length) throw new Error("Tap at least one item in the stock list to add it");
      const empty = lines.find((l) => !(Number(l.qty) > 0));
      if (empty) throw new Error(`Type how much ${empty.item.name} is used`);
      const changes = costs ? [...new Set(lines.map((l) => l.item))].map((i) => setupChanges(i, setupOf(i))).filter(Boolean) : [];
      if (changes.length) {
        await api("/recipes/ingredients", { method: "PUT", body: { items: changes } });
        // Saved now, so a retry after an error below doesn't send them again.
        for (const c of changes) {
          const i = byId.get(c.id);
          if (c.price !== undefined) i.avg_cost = Number(c.price);
          if ("recipe_per_unit" in c) Object.assign(i, { recipe_per_unit: c.recipe_per_unit, recipe_unit: c.recipe_unit });
        }
      }
      await api(`/recipes/${kind}/${id}`, {
        method: "POST",
        body: {
          yield_qty: f.yield_qty.value,
          effective_from: f.effective_from.value,
          portion_note: f.portion_note.value,
          method: f.method.value,
          lines: lines.map((l) => ({ item_id: l.item.id, qty: l.qty, waste_pct: l.waste || 0, note: l.note, in_recipe_unit: l.measured })),
        },
      });
      toast("Recipe saved");
      route();
    },
  });

  const list = $("#pick-list", form);
  const search = $("#pick-search", form);
  const body = $("#rl-body", form);

  function matches() {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    return choices.filter((i) => words.every((w) => `${i.name} ${i.cat}`.toLowerCase().includes(w)));
  }
  function drawList() {
    const found = matches();
    let cat = null;
    list.innerHTML = found.length
      ? found.map((i) => {
          const head = i.cat !== cat ? `<div class="pick-cat">${esc((cat = i.cat))}</div>` : "";
          const added = lines.some((l) => l.item.id === i.id);
          return `${head}<button type="button" data-pick="${i.id}" class="${added ? "added" : ""}"><span>${esc(i.name)}</span><span class="muted">${added ? "✓ Added" : "+ Add"}</span></button>`;
        }).join("")
      : `<p class="empty">No stock item matches. Add it on the Items page first.</p>`;
  }

  /** Cost of a line in RM, or null while its price or pack size is not known. */
  function lineCost(l) {
    const s = setupOf(l.item);
    const one = l.item.item_type === "prep" ? l.item.cost : Number(s.price) || null;
    if (one == null) return null;
    const per = l.measured ? Number(s.contents) : 1;
    if (!(per > 0)) return null;
    return ((Number(l.qty) || 0) / per / (1 - Math.min(Number(l.waste) || 0, 99) / 100)) * one;
  }

  function unitChoices(l) {
    const s = setupOf(l.item);
    const list = [["stock", l.item.unit]];
    if (Number(s.contents) > 0) list.unshift(["measured", s.unit]);
    return options(list, l.measured ? "measured" : "stock");
  }

  function drawLines() {
    body.innerHTML = lines.length
      ? lines.map((l, n) => {
          const s = setupOf(l.item);
          const prep = l.item.item_type === "prep";
          const one = esc(l.item.unit);
          return `<div class="rl" data-n="${n}">
            <div class="rl-main"><strong>${esc(l.item.name)}</strong>
              <span class="ing-field"><input name="qty" aria-label="Amount of ${esc(l.item.name)}" type="number" min="0" step="any" value="${esc(l.qty)}" placeholder="Amount" /><select name="measure" aria-label="Unit">${unitChoices(l)}</select></span>
              ${costs ? `<span class="rl-cost num"></span>` : ""}
              <button type="button" class="btn ghost small" data-del aria-label="Remove ${esc(l.item.name)}">✕</button></div>
            <div class="rl-more">
              ${costs && !prep ? `<label>Price for 1 ${one} (RM) <input name="price" type="number" min="0" step="any" value="${s.price}" placeholder="Not set" /></label>
              <label>1 ${one} contains <span class="ing-field"><input name="contents" type="number" min="0" step="any" value="${s.contents}" placeholder="e.g. 1000" /><select name="unit" aria-label="Measured in">${options(RECIPE_UNITS, s.unit)}</select></span></label>` : ""}
              <label>Waste % <input name="waste" type="number" min="0" max="99" step="any" value="${esc(l.waste)}" placeholder="0" /></label>
            </div></div>`;
        }).join("")
      : `<p class="empty">No ingredients yet.</p>`;
    drawCosts();
  }

  function drawCosts() {
    if (!costs) return;
    let total = 0;
    const unknown = [];
    $$(".rl", body).forEach((el) => {
      const l = lines[Number(el.dataset.n)];
      const c = lineCost(l);
      if (c == null) unknown.push(l.item.name);
      else total += c;
      $(".rl-cost", el).innerHTML = c == null ? badge(l.item.item_type === "prep" ? "Not costed yet" : "Price?", "warn") : fmtMoney(c, c > 0 && c < 0.1 ? 4 : 2);
    });
    const each = total / (Number(form.yield_qty.value) || 1);
    const share = price > 0 && !unknown.length ? ` · ${fmtNum(Math.round((each / price) * 1000) / 10)}% of the ${fmtMoney(price)} price` : "";
    $("#rl-total", form).innerHTML = !lines.length ? "" : unknown.length
      ? `<strong>${fmtMoney(each)} so far</strong><span>No price yet for ${esc(unknown.join(", "))}</span>`
      : `<strong>Cost per ${esc(unit)}: ${fmtMoney(each, unit === "serving" ? 2 : 4)}</strong><span>${share.replace(/^ · /, "")}</span>`;
  }

  function add(item) {
    const at = lines.findIndex((l) => l.item === item);
    let n = at;
    if (at < 0) n = lines.push({ item, qty: "", waste: "", note: null, measured: Number(setupOf(item).contents) > 0 && (costs || !!item.recipe_per_unit) }) - 1;
    drawLines();
    drawList();
    const qty = $(`.rl[data-n="${n}"] [name=qty]`, body);
    qty.focus();
    qty.scrollIntoView({ block: "nearest" });
  }

  search.addEventListener("input", drawList);
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault(); // Enter adds the first match instead of saving the recipe
    const first = search.value.trim() && matches()[0];
    if (first) add(first);
  });
  list.addEventListener("click", (e) => {
    const b = e.target.closest("[data-pick]");
    if (b) add(byId.get(Number(b.dataset.pick)));
  });
  body.addEventListener("click", (e) => {
    const b = e.target.closest("[data-del]");
    if (!b) return;
    lines.splice(Number(b.closest(".rl").dataset.n), 1);
    drawLines();
    drawList();
  });
  body.addEventListener("input", (e) => {
    const el = e.target.closest(".rl");
    const l = lines[Number(el.dataset.n)];
    const { name, value } = e.target;
    if (name === "qty") l.qty = value;
    else if (name === "waste") l.waste = value;
    else if (name === "measure") l.measured = value === "measured";
    else {
      const s = setupOf(l.item);
      const had = Number(s.contents) > 0;
      s[name] = value;
      const has = Number(s.contents) > 0;
      // A size was just typed or cleared: measure in it, or go back to whole units.
      if (had !== has) for (const x of lines) if (x.item === l.item) x.measured = has;
      $("[name=measure]", el).innerHTML = unitChoices(l);
    }
    drawCosts();
  });
  form.yield_qty.addEventListener("input", drawCosts);
  drawList();
  drawLines();
}

function makeBatchDialog(item, r) {
  const need = r.lines.map((l) => `<li>${esc(l.item_name)}: ${fmtNum(l.gross_qty)} ${esc(l.unit)} per batch (in stock ${fmtNum(l.in_stock)} ${esc(l.stock_unit)})</li>`).join("");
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
