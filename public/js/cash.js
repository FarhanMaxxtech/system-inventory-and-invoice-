"use strict";
// Cash flow: overview, cash book, bank-ins with proof, cash counts / bank balance checks, accounts.

const cashState = { from: monthStart(), to: today(), account: "" };

async function cashMeta() {
  return (state.cashMeta = await api("/cash/meta"));
}
const activeAccounts = (m, kind) => m.accounts.filter((a) => a.active && (!kind || a.kind === kind));
const accountOptions = (list, selected) => options(list.map((a) => [a.id, `${a.name} (${fmtMoney(a.balance)})`]), selected);

async function uploadCashProof(file) {
  if (!file || !file.size) return null;
  let body = file;
  let type = file.type || "application/octet-stream";
  // Phone photos are shrunk before upload so they save quickly; PDFs go as they are.
  if (/^image\/(jpeg|png|webp)$/.test(type) && typeof prepareImage === "function") {
    try {
      body = (await prepareImage(file)).blob;
      type = body.type || "image/jpeg";
    } catch {}
  }
  const doc = await api("/cash-files", { method: "POST", raw: body, headers: { "Content-Type": type, "X-Filename": encodeURIComponent(file.name || "proof") } });
  return doc.id;
}
async function openCashProof(id) {
  window.open(URL.createObjectURL(await api(`/cash-files/${id}`, { blob: true })), "_blank");
}
const proofInput = (labelText = "Proof (photo or PDF)") =>
  `<label>${esc(labelText)} <input type="file" name="proof" accept="image/*,application/pdf" /></label>`;

// ---------- dialogs ----------

async function moneyDialog(direction, entry = null, after = () => route()) {
  const m = await cashMeta();
  const list = activeAccounts(m);
  if (!list.length) return toast("Add a cash or bank account first (Accounts tab)", true);
  const v = entry || { direction, entry_date: today(), account_id: (activeAccounts(m, "cash")[0] || list[0]).id };
  const cats = v.direction === "in" ? m.in_categories : m.out_categories;
  const catList = cats.includes(v.category) || !v.category ? cats : [...cats, v.category];
  openDialog({
    title: entry ? "Edit entry" : v.direction === "in" ? "Money in" : "Money out",
    body: `<div class="row"><label>Account <select name="account_id">${accountOptions(list, v.account_id)}</select></label>
        <label>Date <input type="date" name="entry_date" value="${esc(v.entry_date)}" max="${today()}" required /></label></div>
      <div class="row"><label>Amount (RM) <input type="number" name="amount" min="0.01" step="0.01" value="${esc(v.amount ?? "")}" required /></label>
        <label>${v.direction === "in" ? "Where the money came from" : "What it was for"} <select name="category" required>${options(catList, v.category, { blank: "Choose…" })}</select></label></div>
      <label>Details <input name="description" value="${esc(v.description || "")}" placeholder="${v.direction === "in" ? "e.g. Sales 17 Dec, closing shift" : "e.g. Ice, gas refill, parking"}" /></label>
      <label>Reference <input name="reference" value="${esc(v.reference || "")}" placeholder="Receipt no, transaction ID…" /></label>
      ${proofInput(v.document_id ? "Replace proof (optional)" : v.direction === "in" ? "Proof (optional): Z-report, settlement slip" : "Proof: receipt or bill photo")}`,
    onSubmit: async (form) => {
      const fd = Object.fromEntries(new FormData(form));
      const docId = (await uploadCashProof(form.proof.files[0])) || v.document_id || null;
      const body = { ...fd, direction: v.direction, document_id: docId };
      delete body.proof;
      await api(entry ? `/cash/entries/${entry.id}` : "/cash/entries", { method: entry ? "PUT" : "POST", body });
      toast("Saved");
      after();
    },
  });
}

async function transferDialog(after = () => route()) {
  const m = await cashMeta();
  const cash = activeAccounts(m, "cash");
  const bank = activeAccounts(m, "bank");
  if (!cash.length || !bank.length) return toast("Add at least one cash account and one bank account first (Accounts tab)", true);
  const all = activeAccounts(m);
  const form = openDialog({
    title: "Bank in",
    body: `<p class="muted">Cash taken out of the drawer and paid into the bank. Upload the deposit slip or the bank's receipt as proof.</p>
      <div class="row"><label>From <select name="from_account_id">${options(all, cash[0].id)}</select></label>
        <label>To <select name="to_account_id">${options(all, bank[0].id)}</select></label></div>
      <div class="row"><label>Date banked <input type="date" name="entry_date" value="${today()}" max="${today()}" required /></label>
        <label>Amount (RM) <input type="number" name="amount" min="0.01" step="0.01" value="${cash[0].balance > 0 ? cash[0].balance : ""}" required /></label></div>
      <label>Slip / transaction reference <input name="reference" placeholder="Deposit slip no or CDM receipt no" /></label>
      <label>Note <input name="description" placeholder="e.g. Takings 15–17 Dec, banked by Aina" /></label>
      ${proofInput("Proof of banking: deposit slip, CDM receipt or screenshot")}
      <p class="hint" id="tr-hint"></p>`,
    submitLabel: "Save bank-in",
    onSubmit: async (f) => {
      const fd = Object.fromEntries(new FormData(f));
      const file = f.proof.files[0];
      if (!file && !f.dataset.warned) {
        f.dataset.warned = "1";
        throw new Error("No proof of banking attached. Add the slip, or press Save again to save it without proof (it stays flagged until you add it).");
      }
      const docId = await uploadCashProof(file);
      delete fd.proof;
      const r = await api("/cash/transfers", { method: "POST", body: { ...fd, document_id: docId } });
      toast(`${r.category} saved`);
      after();
    },
  });
  const hint = () => {
    const a = all.find((x) => String(x.id) === form.from_account_id.value);
    const b = all.find((x) => String(x.id) === form.to_account_id.value);
    const kind = a?.kind === "cash" && b?.kind === "bank" ? "Bank in" : a?.kind === "bank" && b?.kind === "cash" ? "Cash withdrawal" : "Transfer";
    $("h2", form).textContent = kind;
    $("#tr-hint", form).textContent = a ? `${a.name} has ${fmtMoney(a.balance)} now.` : "";
  };
  form.from_account_id.addEventListener("change", hint);
  form.to_account_id.addEventListener("change", hint);
  hint();
}

const NOTES = [100, 50, 20, 10, 5, 1];
const COINS = [0.5, 0.2, 0.1, 0.05];

async function checkDialog(accountId, after = () => route()) {
  const m = await cashMeta();
  const list = activeAccounts(m);
  if (!list.length) return toast("Add a cash or bank account first (Accounts tab)", true);
  const first = list.find((a) => a.id === Number(accountId)) || activeAccounts(m, "cash")[0] || list[0];
  const canAdjust = can("cash.verify");
  const form = openDialog({
    title: "Count cash / check bank balance",
    wide: true,
    body: `<div class="row"><label>Account <select name="account_id">${accountOptions(list, first.id)}</select></label>
        <label>As at end of <input type="date" name="check_date" value="${today()}" max="${today()}" required /></label></div>
      <div id="denoms">
        <p class="hint">Count each note and coin, or type the total below.</p>
        <div class="denoms">${[...NOTES, ...COINS].map((d) => `<label class="denom">RM ${d < 1 ? d.toFixed(2) : d} <input type="number" min="0" step="1" data-d="${d}" inputmode="numeric" /></label>`).join("")}</div>
      </div>
      <div class="row3"><label id="counted-label">Cash counted (RM) <input type="number" name="counted" step="0.01" required /></label>
        <div class="field"><span class="field-label">Book says</span><strong id="expected">…</strong></div>
        <div class="field"><span class="field-label">Difference</span><strong id="diff">—</strong></div></div>
      <label>Note <input name="note" placeholder="Who counted, reason for any difference" /></label>
      ${proofInput("Proof (optional): count sheet or bank statement")}
      ${canAdjust ? `<label class="check"><input type="checkbox" name="adjust" /> Book the difference so the book matches this balance</label>` : ""}`,
    submitLabel: "Save check",
    onSubmit: async (f) => {
      const docId = await uploadCashProof(f.proof.files[0]);
      const r = await api("/cash/checks", {
        method: "POST",
        body: { account_id: f.account_id.value, check_date: f.check_date.value, counted: f.counted.value, note: f.note.value, document_id: docId, adjust: !!f.adjust?.checked },
      });
      toast(Math.abs(r.difference) < 0.005 ? "Balanced ✓" : `Saved. Difference ${fmtMoney(r.difference)}`, Math.abs(r.difference) >= 0.005);
      after();
    },
  });
  let expected = null;
  const showDiff = () => {
    const c = form.counted.value === "" ? null : Number(form.counted.value);
    const el = $("#diff", form);
    if (c == null || expected == null) return (el.textContent = "—");
    const d = Math.round((c - expected) * 100) / 100;
    el.innerHTML = Math.abs(d) < 0.005 ? badge("Balanced", "ok") : badge(`${d > 0 ? "Over" : "Short"} ${fmtMoney(Math.abs(d))}`, "bad");
  };
  const refresh = async () => {
    const acc = list.find((a) => String(a.id) === form.account_id.value);
    $("#denoms", form).hidden = acc?.kind !== "cash";
    $("#counted-label", form).firstChild.textContent = acc?.kind === "cash" ? "Cash counted (RM) " : "Balance on bank statement (RM) ";
    $("#expected", form).textContent = "…";
    const r = await api(`/cash/expected?account_id=${form.account_id.value}&date=${form.check_date.value}`).catch(() => null);
    expected = r?.expected ?? null;
    $("#expected", form).textContent = expected == null ? "—" : fmtMoney(expected);
    showDiff();
  };
  $$("[data-d]", form).forEach((i) =>
    i.addEventListener("input", () => {
      const total = $$("[data-d]", form).reduce((t, x) => t + Number(x.dataset.d) * (Number(x.value) || 0), 0);
      form.counted.value = (Math.round(total * 100) / 100).toFixed(2);
      showDiff();
    })
  );
  form.counted.addEventListener("input", showDiff);
  form.account_id.addEventListener("change", refresh);
  form.check_date.addEventListener("change", refresh);
  refresh();
}

function accountDialog(a = null) {
  const v = a || { kind: "cash", opening_balance: 0, opening_date: today(), invoice_methods: [], active: true };
  const methods = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque", ewallet: "E-wallet", other: "Other" };
  openDialog({
    title: a ? "Edit account" : "Add account",
    body: `<div class="row"><label>Name <input name="name" required value="${esc(v.name || "")}" placeholder="e.g. Cash drawer, Maybank current" /></label>
        <label>Type <select name="kind">${options([["cash", "Cash (drawer, safe, petty cash)"], ["bank", "Bank account"]], v.kind)}</select></label></div>
      <div class="row"><label>Bank <input name="bank_name" value="${esc(v.bank_name || "")}" placeholder="For bank accounts" /></label>
        <label>Account no <input name="account_no" value="${esc(v.account_no || "")}" /></label></div>
      <div class="row"><label>Start date <input type="date" name="opening_date" value="${esc(v.opening_date)}" required /></label>
        <label>Balance on the start date (RM) <input type="number" name="opening_balance" step="0.01" value="${esc(v.opening_balance)}" required /></label></div>
      <p class="hint">Use the cash you counted, or the bank statement balance, at the start of that day. Only money from that date on is tracked.</p>
      <div class="field"><span class="field-label">Supplier payments recorded on invoices paid by…</span>
        <div class="checks">${Object.entries(methods).map(([k, l]) => `<label class="check"><input type="checkbox" name="m_${k}" ${v.invoice_methods.includes(k) ? "checked" : ""} /> ${l}</label>`).join("")}</div>
        <span class="hint">…come out of this account automatically, so you don't key them in twice. Each method can belong to one account.</span></div>
      ${a ? `<label class="check"><input type="checkbox" name="active" ${v.active ? "checked" : ""} /> In use</label>` : ""}`,
    onSubmit: async (form) => {
      const fd = Object.fromEntries(new FormData(form));
      const body = {
        name: fd.name, kind: fd.kind, bank_name: fd.bank_name, account_no: fd.account_no, opening_date: fd.opening_date, opening_balance: fd.opening_balance,
        invoice_methods: Object.keys(methods).filter((k) => form[`m_${k}`].checked),
        ...(a ? { active: form.active.checked } : {}),
      };
      await api(a ? `/cash/accounts/${a.id}` : "/cash/accounts", { method: a ? "PUT" : "POST", body });
      toast("Account saved");
      route();
    },
  });
}

function cashActions() {
  return can("cash.record")
    ? `<div class="toolbar cash-actions">
        <button class="btn primary" data-cash="in">+ Money in</button>
        <button class="btn" data-cash="out">− Money out</button>
        <button class="btn" data-cash="bankin">Bank in</button>
        <button class="btn" data-cash="check">Count cash / check bank</button></div>`
    : "";
}
function wireCashActions(main) {
  $$("[data-cash]", main).forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.cash;
      if (k === "in" || k === "out") moneyDialog(k);
      else if (k === "bankin") transferDialog();
      else checkDialog(b.dataset.account);
    })
  );
}
const dateRange = () => `<label class="inline">From <input type="date" id="c-from" value="${cashState.from}" /></label>
  <label class="inline">To <input type="date" id="c-to" value="${cashState.to}" /></label>`;
function wireDateRange(main) {
  $("#c-from", main).addEventListener("change", (e) => ((cashState.from = e.target.value), route()));
  $("#c-to", main).addEventListener("change", (e) => ((cashState.to = e.target.value), route()));
}

// ---------- overview ----------

registerView("cash", {
  title: "Cash flow",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const d = await api(`/cash/overview?from=${cashState.from}&to=${cashState.to}`);
    if (!d.accounts.length) {
      main.innerHTML = `<div class="page-head"><h1>Cash flow</h1></div>
        <div class="card"><h3>Set up your accounts first</h3>
        <p>Add where your money is kept: usually a <strong>Cash drawer</strong> (and petty cash or a safe, if you have them) and your <strong>bank account</strong>.
        For each one, enter the balance on the day you start, from a cash count or your bank statement.</p>
        ${can("cash.accounts") ? `<button class="btn primary" id="first-acc">+ Add account</button>` : `<p class="muted">Ask the owner or finance to add them.</p>`}</div>`;
      $("#first-acc")?.addEventListener("click", () => accountDialog());
      return;
    }
    const tile = (value, labelText, href, cls = "") =>
      `<a class="tile ${cls}" ${href ? `href="${href}"` : ""}><span class="value">${esc(value)}</span><span class="label">${esc(labelText)}</span></a>`;
    const alerts = [
      d.over_limit && [`Cash on hand is ${fmtMoney(d.cash_on_hand)}, above your limit of ${fmtMoney(d.hold_limit)}. Bank it in soon.`, "bad"],
      d.bankins_no_proof && [`${d.bankins_no_proof} bank-in${d.bankins_no_proof > 1 ? "s have" : " has"} no proof of banking attached.`, "bad"],
      d.negative_accounts.length && [`Below zero: ${d.negative_accounts.join(", ")}. Something is missing from the book, or was keyed in twice.`, "bad"],
      d.bank_unchecked && [`${d.bank_unchecked} bank line${d.bank_unchecked > 1 ? "s are" : " is"} older than 3 days and not yet ticked against the bank statement.`, "warn"],
      d.out_no_proof && [`${d.out_no_proof} payment${d.out_no_proof > 1 ? "s" : ""} in the last 30 days ha${d.out_no_proof > 1 ? "ve" : "s"} no receipt attached.`, "warn"],
      ...d.accounts
        .filter((a) => a.active && a.last_check && Math.abs(a.last_check.difference) >= 0.005 && !a.last_check.adjusted)
        .map((a) => [`Last check of ${a.name} (${fmtDate(a.last_check.check_date)}) was ${a.last_check.difference > 0 ? "over" : "short"} by ${fmtMoney(Math.abs(a.last_check.difference))}.`, "warn"]),
    ].filter(Boolean);
    const catTable = (dir) => {
      const rows = d.by_category.filter((r) => r.direction === dir);
      return tableHtml([["category", dir === "in" ? "Money in from" : "Money out for"], ["lines", "Lines", "num"], ["total", "Total", "money"]], rows, {
        empty: "Nothing in these dates.",
        totals: rows.length ? { total: dir === "in" ? d.money_in : d.money_out } : undefined,
      });
    };
    main.innerHTML = `<div class="page-head"><h1>Cash flow</h1><span class="spacer"></span>
        ${d.last_bank_in ? `<span class="muted">Last bank-in ${fmtDate(d.last_bank_in)}</span>` : ""}</div>
      ${cashActions()}
      ${alerts.length ? alerts.map(([t, c]) => `<p class="note ${c === "bad" ? "bad" : ""}">${esc(t)}</p>`).join("") : `<div class="all-clear">✓ All clear. Every bank-in has proof and the balances look right.</div>`}
      <h2 class="section">Right now</h2>
      <div class="summary">
        ${tile(fmtMoney(d.cash_on_hand), "Cash on hand (not yet banked)", "#/cashbook", d.over_limit ? "bad" : "")}
        ${tile(fmtMoney(d.in_bank), "In the bank (per this book)", "#/cashbook")}
        ${tile(fmtMoney(d.total), "Total cash & bank")}
      </div>
      <div class="card section"><h3>Accounts</h3>${tableHtml(
        [["name_html", "Account", "html"], ["type", "Type"], ["balance", "Balance now", "money"], ["check", "Last count / statement check", "html"], ["act", "", "html"]],
        d.accounts.filter((a) => a.active).map((a) => ({
          ...a,
          name_html: `<a href="#/cashbook" data-acc="${a.id}">${esc(a.name)}</a>`,
          type: a.kind === "cash" ? "Cash" : `Bank${a.bank_name ? " · " + a.bank_name : ""}`,
          check: a.last_check
            ? `${fmtDate(a.last_check.check_date)} ${Math.abs(a.last_check.difference) < 0.005 ? badge("Balanced", "ok") : badge(`${a.last_check.difference > 0 ? "Over" : "Short"} ${fmtMoney(Math.abs(a.last_check.difference))}${a.last_check.adjusted ? " (booked)" : ""}`, a.last_check.adjusted ? "warn" : "bad")}`
            : `<span class="muted">Never checked</span>`,
          act: can("cash.record") ? `<button class="btn small" data-cash="check" data-account="${a.id}">${a.kind === "cash" ? "Count" : "Check"}</button>` : "",
        }))
      )}</div>
      <h2 class="section">Money in and out</h2>
      <div class="toolbar">${dateRange()}</div>
      <div class="summary">
        ${tile(fmtMoney(d.money_in), "Money in")}
        ${tile(fmtMoney(d.money_out), "Money out")}
        ${tile(fmtMoney(d.net), d.net >= 0 ? "Net cash in" : "Net cash out", "", d.net < 0 ? "warn" : "")}
      </div>
      <p class="hint">Bank-ins and transfers between your own accounts are left out here, because they don't change the total.</p>
      <div class="grid2"><div class="card">${catTable("in")}</div><div class="card">${catTable("out")}</div></div>`;
    wireCashActions(main);
    wireDateRange(main);
    $$("[data-acc]", main).forEach((a) => a.addEventListener("click", () => (cashState.account = a.dataset.acc)));
  },
});

// ---------- cash book ----------

registerView("cashbook", {
  title: "Cash book",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const m = await cashMeta();
    const q = new URLSearchParams({ from: cashState.from, to: cashState.to, ...(cashState.account ? { account_id: cashState.account } : {}) });
    const d = await api(`/cash/ledger?${q}`);
    const one = !!cashState.account;
    const filter = cashState.filter || "all";
    const rows = d.rows.filter((r) =>
      filter === "noproof" ? !r.document_id && !r.check_id : filter === "unchecked" ? !r.verified_at && r.account_kind === "bank" : filter === "bankins" ? !!r.transfer_id : true
    );
    const canVerify = can("cash.verify");
    const key = (r) => `${r.source}:${r.id}`;
    const details = (r) =>
      [
        r.description ? esc(r.description) : "",
        r.transfer_id && r.other_account ? `<span class="muted">${r.direction === "out" ? "to" : "from"} ${esc(r.other_account)}</span>` : "",
        r.invoice_id ? `<a href="#/invoices/${r.invoice_id}" class="muted">from Invoices</a>` : "",
        r.check_id ? `<span class="muted">from a balance check</span>` : "",
      ].filter(Boolean).join(" · ");
    main.innerHTML = `<div class="page-head"><h1>Cash book</h1><span class="spacer"></span>
        <button class="btn ghost" id="cb-csv">Download CSV</button></div>
      ${cashActions()}
      <div class="toolbar">
        <label class="inline">Account <select id="cb-acc">${options(m.accounts.map((a) => [a.id, a.name]), cashState.account, { blank: "All accounts" })}</select></label>
        ${dateRange()}
        <label class="inline">Show <select id="cb-filter">${options([["all", "Everything"], ["bankins", "Bank-ins & transfers"], ["noproof", "Missing proof"], ["unchecked", "Not ticked against bank"]], filter)}</select></label>
      </div>
      ${one ? `<div class="summary">
        <div class="tile"><span class="value">${fmtMoney(d.opening)}</span><span class="label">Balance at start</span></div>
        <div class="tile"><span class="value">${fmtMoney(d.money_in)}</span><span class="label">Money in</span></div>
        <div class="tile"><span class="value">${fmtMoney(d.money_out)}</span><span class="label">Money out</span></div>
        <div class="tile ${d.closing < 0 ? "bad" : ""}"><span class="value">${fmtMoney(d.closing)}</span><span class="label">Balance at end</span></div></div>`
        : `<p class="hint">Pick one account to see its running balance.</p>`}
      ${tableHtml(
        [
          ["date", "Date", "date"],
          ...(one ? [] : [["account_name", "Account"]]),
          ["category", "Type"],
          ["details", "Details", "html"],
          ["reference", "Ref"],
          ["in", "In", "money"],
          ["out", "Out", "money"],
          ...(one ? [["balance", "Balance", "money"]] : []),
          ["proof", "Proof", "html"],
          ["checked", "Checked", "html"],
          ["act", "", "html"],
        ],
        rows.map((r) => ({
          ...r,
          details: details(r),
          in: r.direction === "in" ? r.amount : null,
          out: r.direction === "out" ? r.amount : null,
          proof: r.document_id
            ? `<button class="btn ghost small" data-proof="${r.document_id}" title="View proof">📎 View</button>`
            : r.check_id ? "" : can("cash.record") ? `<button class="btn small ${r.transfer_id ? "danger" : ""}" data-addproof="${key(r)}">+ Add</button>` : badge("Missing", "warn"),
          checked: canVerify
            ? `<label class="check" title="${r.verified_at ? esc(`Ticked by ${r.verified_by} ${fmtDateTime(r.verified_at)}`) : "Tick once you see it on the bank statement"}"><input type="checkbox" data-verify="${key(r)}" ${r.verified_at ? "checked" : ""} /></label>`
            : r.verified_at ? badge("✓", "ok") : "",
          act: r.source === "entry" && can("cash.record") && !r.verified_at
            ? `${!r.transfer_id && !r.check_id ? `<button class="btn ghost small" data-edit="${r.id}">Edit</button>` : ""}<button class="btn ghost small" data-del="${r.id}" title="Delete">✕</button>`
            : "",
        })),
        { empty: "Nothing in these dates." }
      )}`;
    wireCashActions(main);
    wireDateRange(main);
    $("#cb-acc").addEventListener("change", (e) => ((cashState.account = e.target.value), route()));
    $("#cb-filter").addEventListener("change", (e) => ((cashState.filter = e.target.value), route()));
    $$("[data-proof]", main).forEach((b) => b.addEventListener("click", () => openCashProof(b.dataset.proof)));
    $$("[data-addproof]", main).forEach((b) =>
      b.addEventListener("click", () => {
        const [source, id] = b.dataset.addproof.split(":");
        openDialog({
          title: "Add proof",
          body: proofInput("Photo or PDF of the slip, receipt or statement line").replace('name="proof"', 'name="proof" required'),
          onSubmit: async (f) => {
            const docId = await uploadCashProof(f.proof.files[0]);
            await api("/cash/proof", { method: "PUT", body: { source, id, document_id: docId } });
            toast("Proof attached");
            route();
          },
        });
      })
    );
    $$("[data-verify]", main).forEach((c) =>
      c.addEventListener("change", async () => {
        const [source, id] = c.dataset.verify.split(":");
        try {
          await api("/cash/verify", { method: "POST", body: { source, id, verified: c.checked } });
          toast(c.checked ? "Ticked as on the bank statement" : "Tick removed");
          route();
        } catch (ex) {
          c.checked = !c.checked;
          toast(ex.message, true);
        }
      })
    );
    $$("[data-edit]", main).forEach((b) => b.addEventListener("click", () => moneyDialog(null, d.rows.find((r) => r.source === "entry" && r.id === Number(b.dataset.edit)))));
    $$("[data-del]", main).forEach((b) =>
      b.addEventListener("click", async () => {
        const r = d.rows.find((x) => x.source === "entry" && x.id === Number(b.dataset.del));
        const msg = r.transfer_id ? "Delete this bank-in / transfer? Both sides are removed." : r.check_id ? "Delete this adjustment? The balance check stays, marked as not booked." : `Delete ${r.category} of ${fmtMoney(r.amount)}?`;
        if (!(await confirmDialog("Delete entry", msg, { okLabel: "Delete" }))) return;
        await api(`/cash/entries/${r.id}`, { method: "DELETE" });
        toast("Deleted");
        route();
      })
    );
    $("#cb-csv").addEventListener("click", () =>
      downloadFile(
        `cash-book-${cashState.from}-to-${cashState.to}.csv`,
        toCsv(
          [["date", "Date"], ["account_name", "Account"], ["category", "Type"], ["description", "Details"], ["reference", "Reference"], ["in", "In"], ["out", "Out"],
            ...(one ? [["balance", "Balance"]] : []), ["has_proof", "Proof"], ["verified_by", "Checked by"], ["created_by", "Entered by"]],
          rows.map((r) => ({ ...r, in: r.direction === "in" ? r.amount : "", out: r.direction === "out" ? r.amount : "", has_proof: r.document_id ? "yes" : "no" }))
        )
      )
    );
  },
});

// ---------- balance checks ----------

registerView("cashchecks", {
  title: "Counts & checks",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const list = await api("/cash/checks");
    main.innerHTML = `<div class="page-head"><h1>Cash counts & bank checks</h1><span class="spacer"></span>
        ${can("cash.record") ? `<button class="btn primary" id="new-check">+ New check</button>` : ""}</div>
      <p class="hint">Count the drawer at closing, and compare the bank statement balance with this book. Any difference shows up here.</p>
      ${tableHtml(
        [["check_date", "Date", "date"], ["account_name", "Account"], ["counted", "Counted / statement", "money"], ["expected", "Book said", "money"],
          ["diff", "Difference", "html"], ["note", "Note"], ["proof", "Proof", "html"], ["created_by", "By"], ["act", "", "html"]],
        list.map((c) => ({
          ...c,
          diff: Math.abs(c.difference) < 0.005 ? badge("Balanced", "ok") : `${badge(`${c.difference > 0 ? "Over" : "Short"} ${fmtMoney(Math.abs(c.difference))}`, "bad")}${c.adjusted ? ` <span class="muted">booked</span>` : ""}`,
          proof: c.document_id ? `<button class="btn ghost small" data-proof="${c.document_id}">📎 View</button>` : "",
          act: can("cash.accounts") ? `<button class="btn ghost small" data-delcheck="${c.id}" title="Delete">✕</button>` : "",
        })),
        { empty: "No counts or checks yet." }
      )}`;
    $("#new-check")?.addEventListener("click", () => checkDialog());
    $$("[data-proof]", main).forEach((b) => b.addEventListener("click", () => openCashProof(b.dataset.proof)));
    $$("[data-delcheck]", main).forEach((b) =>
      b.addEventListener("click", async () => {
        if (!(await confirmDialog("Delete check", "Delete this check? Any difference it booked is removed too.", { okLabel: "Delete" }))) return;
        await api(`/cash/checks/${b.dataset.delcheck}`, { method: "DELETE" });
        toast("Deleted");
        route();
      })
    );
  },
});

// ---------- accounts ----------

registerView("cashaccounts", {
  title: "Accounts",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const m = await cashMeta();
    const methods = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque", ewallet: "E-wallet", other: "Other" };
    main.innerHTML = `<div class="page-head"><h1>Cash & bank accounts</h1><span class="spacer"></span>
        ${can("cash.accounts") ? `<button class="btn primary" id="add-acc">+ Add account</button>` : ""}</div>
      ${tableHtml(
        [["name_html", "Account", "html"], ["type", "Type"], ["account_no", "Account no"], ["opening_date", "Started", "date"], ["opening_balance", "Starting balance", "money"],
          ["balance", "Balance now", "money"], ["inv", "Invoice payments by"], ["act", "", "html"]],
        m.accounts.map((a) => ({
          ...a,
          name_html: `${esc(a.name)}${a.active ? "" : " " + badge("Not in use")}`,
          type: a.kind === "cash" ? "Cash" : `Bank${a.bank_name ? " · " + a.bank_name : ""}`,
          inv: a.invoice_methods.map((k) => methods[k] || k).join(", ") || "—",
          act: can("cash.accounts") ? `<button class="btn ghost small" data-editacc="${a.id}">Edit</button>` : "",
        })),
        { empty: "No accounts yet. Add your cash drawer and your bank account." }
      )}
      <p class="hint">Cash on hand above ${fmtMoney(m.hold_limit)} is flagged so it gets banked in. Change the limit and the money-in / money-out lists in Settings → Cash flow.</p>`;
    $("#add-acc")?.addEventListener("click", () => accountDialog());
    $$("[data-editacc]", main).forEach((b) => b.addEventListener("click", () => accountDialog(m.accounts.find((a) => a.id === Number(b.dataset.editacc)))));
  },
});
