"use strict";
// Cash flow, kept simple: an Overview with the cash drawer and bank balances and three big buttons,
// and a History of every line. Details (slip photo, change, delete, tick against bank) open when you tap a line.

const cashState = { month: today().slice(0, 7), account: "" };
const METHOD_NAMES = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque", ewallet: "E-wallet", other: "Other" };

async function cashMeta() {
  return (state.cashMeta = await api("/cash/meta"));
}
const activeAccounts = (m, kind) => m.accounts.filter((a) => a.active && (!kind || a.kind === kind));
const monthRange = (ym) => {
  const [y, mo] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  return { from: `${ym}-01`, to: last < today() ? last : today() };
};
const monthLabel = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });
const shiftMonth = (ym, n) => {
  const d = new Date(`${ym}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
function monthPicker() {
  const next = shiftMonth(cashState.month, 1);
  return `<div class="month-pick"><button class="btn ghost small" data-month="-1" aria-label="Previous month">‹</button>
    <strong>${esc(monthLabel(cashState.month))}</strong>
    <button class="btn ghost small" data-month="1" aria-label="Next month" ${next > today().slice(0, 7) ? "disabled" : ""}>›</button></div>`;
}
function wireMonthPicker(main) {
  $$("[data-month]", main).forEach((b) => b.addEventListener("click", () => ((cashState.month = shiftMonth(cashState.month, Number(b.dataset.month))), route())));
}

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
const photoInput = (text) => `<label>${esc(text)} <input type="file" name="proof" accept="image/*,application/pdf" /></label>`;

// Pick an account with big buttons instead of a drop-down. Hidden when there is only one choice.
function accountPicker(list, selected, labelText, name = "account_id") {
  if (list.length === 1) return `<input type="hidden" name="${name}" value="${list[0].id}" />`;
  return `<div class="field"><span class="field-label">${esc(labelText)}</span><div class="seg">${list
    .map((a) => `<label><input type="radio" name="${name}" value="${a.id}" ${a.id === selected ? "checked" : ""} /><span>${esc(a.name)}</span></label>`)
    .join("")}</div></div>`;
}

// ---------- the three buttons ----------

async function moneyDialog(direction, entry = null) {
  const m = await cashMeta();
  const list = activeAccounts(m);
  const v = entry || { direction, entry_date: today(), account_id: (activeAccounts(m, "cash")[0] || list[0]).id };
  const cats = v.direction === "in" ? m.in_categories : m.out_categories;
  const catList = cats.includes(v.category) || !v.category ? cats : [...cats, v.category];
  openDialog({
    title: entry ? "Change entry" : v.direction === "in" ? "Money in" : "Money out",
    body: `${accountPicker(list, v.account_id, v.direction === "in" ? "Into" : "Paid from")}
      <label>Amount (RM) <input type="number" name="amount" min="0.01" step="0.01" inputmode="decimal" value="${esc(v.amount ?? "")}" required class="big-input" /></label>
      <label>${v.direction === "in" ? "From" : "For"} <select name="category" required>${options(catList, v.category, { blank: "Choose…" })}</select></label>
      <label>Note (optional) <input name="description" value="${esc(v.description || "")}" placeholder="${v.direction === "in" ? "e.g. Today's sales" : "e.g. Ice, gas refill"}" /></label>
      ${photoInput(v.direction === "in" ? "Photo (optional)" : "Photo of the receipt")}
      <label>Date <input type="date" name="entry_date" value="${esc(v.date || v.entry_date)}" max="${today()}" required /></label>`,
    onSubmit: async (form) => {
      const fd = Object.fromEntries(new FormData(form));
      delete fd.proof;
      const docId = (await uploadCashProof(form.proof.files[0])) || v.document_id || null;
      await api(entry ? `/cash/entries/${entry.id}` : "/cash/entries", {
        method: entry ? "PUT" : "POST",
        body: { ...fd, direction: v.direction, reference: v.reference || null, document_id: docId },
      });
      toast("Saved");
      route();
    },
  });
}

// Suggested bank-in: drawer cash minus the float, rounded down to the bank-in step (e.g. RM 5).
const floatOf = (a) => Number(a.float_amount || 0);
function suggestedBankIn(a, step) {
  const spare = a.balance - floatOf(a);
  return spare > 0 ? Math.floor((spare + 0.0001) / step) * step : 0;
}

async function bankInDialog() {
  const m = await cashMeta();
  const cash = activeAccounts(m, "cash");
  const bank = activeAccounts(m, "bank");
  const step = m.bankin_step || 10;
  if (!cash.length || !bank.length) return toast("You need a cash account and a bank account first (Accounts)", true);
  const first = suggestedBankIn(cash[0], step);
  const form = openDialog({
    title: "Bank in",
    body: `${accountPicker(cash, cash[0].id, "Cash taken from", "from_account_id")}
      ${accountPicker(bank, bank[0].id, "Paid into", "to_account_id")}
      <label>Amount banked (RM) <input type="number" name="amount" min="${step}" step="${step}" inputmode="decimal" value="${first > 0 ? first.toFixed(2) : ""}" required class="big-input" /></label>
      <div class="bankin-sum" id="bi-sum"></div>
      ${photoInput("Photo of the bank-in slip")}
      <label>Date <input type="date" name="entry_date" value="${today()}" max="${today()}" required /></label>`,
    submitLabel: "Save",
    onSubmit: async (f) => {
      const amount = Number(f.amount.value);
      if (Math.abs(amount / step - Math.round(amount / step)) > 0.0001) throw new Error(`Bank in round amounts of RM ${step} (e.g. ${fmtMoney(Math.floor(amount / step) * step, 0)}).`);
      const file = f.proof.files[0];
      if (!file && !f.dataset.warned) {
        f.dataset.warned = "1";
        throw new Error("Please add a photo of the slip. (Or press Save again to add it later.)");
      }
      const fd = Object.fromEntries(new FormData(f));
      delete fd.proof;
      await api("/cash/transfers", { method: "POST", body: { ...fd, document_id: await uploadCashProof(file) } });
      toast("Bank-in saved");
      route();
    },
  });
  const from = () => cash.find((a) => String(a.id) === new FormData(form).get("from_account_id")) || cash[0];
  const summary = () => {
    const a = from();
    const amount = Number(form.amount.value) || 0;
    const carry = Math.round((a.balance - floatOf(a) - amount) * 100) / 100;
    const rows = [
      [`In ${a.name} now`, fmtMoney(a.balance)],
      ...(floatOf(a) ? [["Float, stays in the drawer", `− ${fmtMoney(floatOf(a))}`]] : []),
      ["Bank in now", `− ${fmtMoney(amount)}`],
      [carry >= 0 ? "Not yet banked (goes in next time)" : "Float will be short by", fmtMoney(Math.abs(carry))],
    ];
    $("#bi-sum", form).innerHTML = `<dl>${rows.map(([k, v], i) => `<dt class="${i === rows.length - 1 ? (carry < 0 ? "bad" : "total") : ""}">${esc(k)}</dt><dd class="${i === rows.length - 1 ? (carry < 0 ? "bad" : "total") : ""}">${v}</dd>`).join("")}</dl>`;
  };
  form.addEventListener("change", (e) => {
    if (e.target.name === "from_account_id") {
      const s = suggestedBankIn(from(), step);
      form.amount.value = s > 0 ? s.toFixed(2) : "";
    }
    summary();
  });
  form.amount.addEventListener("input", summary);
  summary();
}

const NOTES = [100, 50, 20, 10, 5, 1];
const COINS = [0.5, 0.2, 0.1, 0.05];

async function countDialog(accountId) {
  const m = await cashMeta();
  const acc = m.accounts.find((a) => a.id === Number(accountId)) || activeAccounts(m, "cash")[0] || activeAccounts(m)[0];
  const isCash = acc.kind === "cash";
  const form = openDialog({
    title: isCash ? `Count ${acc.name}` : `Check ${acc.name}`,
    body: `<label>${isCash ? "How much cash is there now? (RM)" : "Balance in your bank app or statement (RM)"}
        <input type="number" name="counted" step="0.01" inputmode="decimal" required class="big-input" /></label>
      ${isCash ? `<details class="denoms-box"><summary>Help me count note by note</summary>
        <div class="denoms">${[...NOTES, ...COINS].map((d) => `<label class="denom">RM ${d < 1 ? d.toFixed(2) : d} <input type="number" min="0" step="1" data-d="${d}" inputmode="numeric" placeholder="0" /></label>`).join("")}</div></details>` : ""}
      <div class="count-result" id="result">…</div>
      ${can("cash.verify") ? `<label class="check" id="adjust-row" hidden><input type="checkbox" name="adjust" /> Use my number as the correct balance from now on</label>` : ""}
      <label>Note (optional) <input name="note" placeholder="${isCash ? "Who counted, why it's different" : ""}" /></label>
      ${photoInput(isCash ? "Photo (optional)" : "Screenshot of the statement (optional)")}
      <details><summary class="muted">Different date</summary><label>As at end of <input type="date" name="check_date" value="${today()}" max="${today()}" /></label></details>`,
    submitLabel: "Save",
    onSubmit: async (f) => {
      const docId = await uploadCashProof(f.proof.files[0]);
      const r = await api("/cash/checks", {
        method: "POST",
        body: { account_id: acc.id, check_date: f.check_date.value || today(), counted: f.counted.value, note: f.note.value, document_id: docId, adjust: !!f.adjust?.checked && !$("#adjust-row", f).hidden },
      });
      toast(Math.abs(r.difference) < 0.005 ? "Matches ✓" : `Saved: ${fmtMoney(Math.abs(r.difference))} ${r.difference > 0 ? "over" : "short"}`, Math.abs(r.difference) >= 0.005);
      route();
    },
  });
  let expected = null;
  const show = () => {
    const c = form.counted.value === "" ? null : Number(form.counted.value);
    const box = $("#result", form);
    const adj = $("#adjust-row", form);
    if (expected == null) return;
    if (c == null) {
      box.className = "count-result";
      box.innerHTML = `The app expects <strong>${fmtMoney(expected)}</strong>`;
      if (adj) adj.hidden = true;
      return;
    }
    const d = Math.round((c - expected) * 100) / 100;
    const ok = Math.abs(d) < 0.005;
    box.className = `count-result ${ok ? "ok" : "bad"}`;
    box.innerHTML = ok ? `✓ Matches the app (${fmtMoney(expected)})` : `${fmtMoney(Math.abs(d))} ${d > 0 ? "more" : "less"} than the app expects (${fmtMoney(expected)})`;
    if (adj) adj.hidden = ok;
  };
  const refresh = async () => {
    const r = await api(`/cash/expected?account_id=${acc.id}&date=${form.check_date.value || today()}`).catch(() => null);
    expected = r?.expected ?? null;
    show();
  };
  $$("[data-d]", form).forEach((i) =>
    i.addEventListener("input", () => {
      const total = $$("[data-d]", form).reduce((t, x) => t + Number(x.dataset.d) * (Number(x.value) || 0), 0);
      form.counted.value = (Math.round(total * 100) / 100).toFixed(2);
      show();
    })
  );
  form.counted.addEventListener("input", show);
  form.check_date.addEventListener("change", refresh);
  refresh();
}

// ---------- accounts ----------

function accountDialog(a = null) {
  const v = a || { kind: "cash", opening_balance: 0, opening_date: today(), invoice_methods: [], active: true };
  openDialog({
    title: a ? `Change ${a.name}` : "Add account",
    body: `<label>Name <input name="name" required value="${esc(v.name || "")}" placeholder="e.g. Petty cash, CIMB" /></label>
      <label>Type <select name="kind">${options([["cash", "Cash"], ["bank", "Bank account"]], v.kind)}</select></label>
      <label>Balance on the start date (RM) <input type="number" name="opening_balance" step="0.01" value="${esc(v.opening_balance)}" required /></label>
      <label>Start date <input type="date" name="opening_date" value="${esc(v.opening_date)}" required /></label>
      <label id="float-field">Float that always stays in the drawer (RM) <input type="number" name="float_amount" min="0" step="0.01" value="${esc(v.float_amount ?? 0)}" /></label>
      <details><summary class="muted">More</summary>
        <label>Bank <input name="bank_name" value="${esc(v.bank_name || "")}" /></label>
        <label>Account no <input name="account_no" value="${esc(v.account_no || "")}" /></label>
        <div class="field"><span class="field-label">Supplier payments on Invoices paid by…</span>
          <div class="checks">${Object.entries(METHOD_NAMES).map(([k, l]) => `<label class="check"><input type="checkbox" name="m_${k}" ${v.invoice_methods.includes(k) ? "checked" : ""} /> ${l}</label>`).join("")}</div>
          <span class="hint">…are taken out of this account automatically.</span></div>
        ${a ? `<label class="check"><input type="checkbox" name="active" ${v.active ? "checked" : ""} /> In use</label>` : ""}
      </details>`,
    onSubmit: async (form) => {
      const fd = Object.fromEntries(new FormData(form));
      await api(a ? `/cash/accounts/${a.id}` : "/cash/accounts", {
        method: a ? "PUT" : "POST",
        body: {
          name: fd.name, kind: fd.kind, float_amount: fd.kind === "cash" ? fd.float_amount || 0 : 0, bank_name: fd.bank_name, account_no: fd.account_no, opening_date: fd.opening_date, opening_balance: fd.opening_balance,
          invoice_methods: Object.keys(METHOD_NAMES).filter((k) => form[`m_${k}`].checked),
          ...(a ? { active: form.active.checked } : {}),
        },
      });
      toast("Saved");
      route();
    },
  });
}

async function manageAccounts() {
  const m = await cashMeta();
  const form = openDialog({
    title: "Accounts",
    cancelLabel: "Close",
    body: `<div class="acc-list">${m.accounts
      .map((a) => `<div class="acc-row"><div><strong>${esc(a.name)}</strong> <span class="muted">${a.kind === "cash" ? "Cash" : "Bank"}${a.active ? "" : " · not in use"}</span>
          <div class="hint">Started ${fmtDate(a.opening_date)} with ${fmtMoney(a.opening_balance)}</div></div>
          <button type="button" class="btn small" data-editacc="${a.id}">Change</button></div>`)
      .join("")}</div>
      <p class="hint">Cash above ${fmtMoney(m.hold_limit)} gets a "bank it in" reminder. Change it in Settings → Cash flow.</p>`,
    actions: [{ label: "+ Add account", onClick: () => (setTimeout(() => accountDialog()), true) }],
  });
  $$("[data-editacc]", form).forEach((b) =>
    b.addEventListener("click", () => {
      $("#dialog").close();
      setTimeout(() => accountDialog(m.accounts.find((a) => a.id === Number(b.dataset.editacc))));
    })
  );
}

// First visit: one short form creates the cash drawer and the bank account.
function setupCard(main) {
  main.innerHTML = `<div class="page-head"><h1>Cash flow</h1></div>
    ${can("cash.accounts") ? `<form class="card setup-card" id="cash-setup">
      <h3>Let's start</h3>
      <p class="muted">Tell the app how much money you have today. From now on it keeps the balance for you.</p>
      <label>Cash in the drawer now (RM) <input type="number" name="cash" step="0.01" inputmode="decimal" required class="big-input" /></label>
      <label>Float to keep in the drawer (RM) <input type="number" name="float" step="0.01" min="0" value="200" /></label>
      <label>Bank balance now (RM) <input type="number" name="bank" step="0.01" inputmode="decimal" required class="big-input" /></label>
      <label>Bank name (optional) <input name="bank_name" placeholder="e.g. Maybank" /></label>
      <p class="error" hidden></p>
      <button class="btn primary big">Start</button>
    </form>` : `<div class="card"><p>The owner needs to set this up first.</p></div>`}`;
  $("#cash-setup")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("/cash/accounts", { method: "POST", body: { name: "Cash drawer", kind: "cash", float_amount: f.float.value || 0, opening_balance: f.cash.value, opening_date: today(), invoice_methods: ["cash"] } });
      await api("/cash/accounts", {
        method: "POST",
        body: { name: f.bank_name.value.trim() || "Bank", bank_name: f.bank_name.value, kind: "bank", opening_balance: f.bank.value, opening_date: today(), invoice_methods: ["bank_transfer", "card", "cheque", "ewallet", "other"] },
      });
      toast("All set");
      route();
    } catch (ex) {
      showFormError(f, ex.message);
    }
  });
}

// ---------- a line's details ----------

function lineDialog(r) {
  const canEdit = r.source === "entry" && can("cash.record") && !r.verified_at;
  const facts = [
    ["Date", fmtDate(r.date)],
    ["Account", r.account_name + (r.other_account ? ` (${r.direction === "out" ? "to" : "from"} ${r.other_account})` : "")],
    ["Amount", `${r.direction === "in" ? "+" : "−"} ${fmtMoney(r.amount)}`],
    ["Note", r.description],
    ["Not yet banked after this", r.transfer_id && r.direction === "out" && r.carried != null ? fmtMoney(r.carried) : ""],
    ["Reference", r.reference],
    ["Entered by", r.created_by],
    ["Seen on bank statement", r.verified_at ? `ticked by ${r.verified_by}, ${fmtDateTime(r.verified_at)}` : ""],
  ].filter(([, x]) => x);
  const form = openDialog({
    title: r.category,
    cancelLabel: "Close",
    body: `<dl class="facts">${facts.map(([k, x]) => `<dt>${esc(k)}</dt><dd>${esc(x)}</dd>`).join("")}</dl>
      ${r.invoice_id ? `<p class="hint">Recorded on <a href="#/invoices/${r.invoice_id}">the invoice</a>. Change it there.</p>` : ""}
      ${r.document_id ? `<p><button type="button" class="btn" id="ln-view">📎 View slip / receipt</button></p>` : ""}
      ${!r.check_id && can("cash.record") ? photoInput(r.document_id ? "Replace photo" : "Add photo of the slip / receipt") : ""}
      ${can("cash.verify") && r.account_kind === "bank" ? `<label class="check"><input type="checkbox" name="verified" ${r.verified_at ? "checked" : ""} /> I can see this on the bank statement</label>` : ""}`,
    submitLabel: "Save",
    onSubmit: async (f) => {
      const file = f.proof?.files[0];
      if (file) await api("/cash/proof", { method: "PUT", body: { source: r.source, id: r.id, document_id: await uploadCashProof(file) } });
      if (f.verified && f.verified.checked !== !!r.verified_at) await api("/cash/verify", { method: "POST", body: { source: r.source, id: r.id, verified: f.verified.checked } });
      toast("Saved");
      route();
    },
    actions: [
      ...(canEdit && !r.transfer_id && !r.check_id ? [{ label: "Change", onClick: () => (setTimeout(() => moneyDialog(null, r)), true) }] : []),
      ...(canEdit
        ? [{
            label: "Delete",
            cls: "danger",
            onClick: () => {
              setTimeout(async () => {
                if (!(await confirmDialog("Delete?", r.transfer_id ? "Delete this bank-in? Both sides are removed." : `Delete ${r.category} of ${fmtMoney(r.amount)}?`, { okLabel: "Delete" }))) return;
                await api(`/cash/entries/${r.id}`, { method: "DELETE" });
                toast("Deleted");
                route();
              });
              return true;
            },
          }]
        : []),
    ],
  });
  $("#ln-view", form)?.addEventListener("click", () => openCashProof(r.document_id));
}

const shortDate = (d) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
function linesTable(rows, { showAccount, showBalance }) {
  if (!rows.length) return `<div class="table-wrap"><p class="empty">Nothing yet.</p></div>`;
  return `<div class="table-wrap"><table class="cash-lines">
    <thead><tr><th>Date</th><th>What</th><th class="num">Amount</th>${showBalance ? `<th class="num">Balance</th>` : ""}<th></th></tr></thead>
    <tbody>${rows
      .map((r, i) => {
        const needsSlip = !r.document_id && !r.check_id && !r.invoice_id && (r.transfer_id || r.direction === "out");
        const carried = r.transfer_id && r.direction === "out" && r.carried > 0 ? `RM ${Number(r.carried).toFixed(2)} not yet banked` : "";
        const sub = [showAccount ? r.account_name : "", r.description, carried].filter(Boolean).join(" · ");
        return `<tr class="clickable" data-line="${i}">
          <td class="nowrap">${shortDate(r.date)}</td>
          <td><strong>${esc(r.category)}</strong><div class="muted small"><span class="m-date">${shortDate(r.date)}${sub ? " · " : ""}</span>${esc(sub)}</div></td>
          <td class="num ${r.transfer_id ? "muted" : r.direction === "in" ? "in" : ""}" ${r.transfer_id ? 'title="Moved between your own accounts: not money in or out"' : ""}>${r.transfer_id ? "⇄" : r.direction === "in" ? "+" : "−"} ${fmtMoney(r.amount)}</td>
          ${showBalance ? `<td class="num">${fmtMoney(r.balance)}</td>` : ""}
          <td>${r.document_id ? "📎" : needsSlip ? badge("No slip", r.transfer_id ? "bad" : "warn") : ""}</td></tr>`;
      })
      .join("")}</tbody></table></div>`;
}
function wireLines(main, rows) {
  $$("[data-line]", main).forEach((tr) => tr.addEventListener("click", (e) => !e.target.closest("a") && lineDialog(rows[Number(tr.dataset.line)])));
}

function bigButtons() {
  return can("cash.record")
    ? `<div class="cash-buttons">
        <button class="btn big in" data-cash="in"><span>+</span> Money in</button>
        <button class="btn big out" data-cash="out"><span>−</span> Money out</button>
        <button class="btn big" data-cash="bankin"><span>🏦</span> Bank in</button></div>`
    : "";
}
function wireButtons(main) {
  $$("[data-cash]", main).forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.cash;
      if (k === "in" || k === "out") moneyDialog(k);
      else if (k === "bankin") bankInDialog();
      else if (k === "count") countDialog(b.dataset.account);
    })
  );
}

// ---------- overview ----------

registerView("cash", {
  title: "Cash flow",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const { from, to } = monthRange(cashState.month);
    const [d, recent] = await Promise.all([api(`/cash/overview?from=${from}&to=${to}`), api(`/cash/ledger?from=${shiftMonth(today().slice(0, 7), -1)}-01&to=${today()}`)]);
    if (!d.accounts.length) return setupCard(main);
    const todo = [
      d.over_limit && `Cash is ${fmtMoney(d.cash_on_hand)}, more than ${fmtMoney(d.hold_limit)}. Time to bank it in.`,
      d.bankins_no_proof && `${d.bankins_no_proof} bank-in${d.bankins_no_proof > 1 ? "s need" : " needs"} a photo of the slip. Open it in History to add one.`,
    ].filter(Boolean);
    const card = (a) => {
      const c = a.last_check;
      const checkText = !c ? (a.kind === "cash" ? "Not counted yet" : "Not checked yet") : `${a.kind === "cash" ? "Counted" : "Checked"} ${fmtDate(c.check_date)}: ${Math.abs(c.difference) < 0.005 ? "✓ matched" : `${fmtMoney(Math.abs(c.difference))} ${c.difference > 0 ? "over" : "short"}`}`;
      return `<div class="card money-card ${a.balance < 0 ? "neg" : ""}">
        <span class="muted">${a.kind === "cash" ? "💵" : "🏦"} ${esc(a.name)}</span>
        <span class="money-big">${fmtMoney(a.balance)}</span>
        ${a.kind === "cash" ? `<div class="split">
            <div><span class="muted">Float</span><strong>${fmtMoney(Math.min(floatOf(a), Math.max(0, a.balance)))}</strong></div>
            <div class="not-banked"><span>Not yet banked</span><strong>${fmtMoney(Math.max(0, a.balance - floatOf(a)))}</strong></div></div>` : ""}
        <span class="hint">${esc(checkText)}</span>
        ${can("cash.record") ? `<button class="btn small" data-cash="count" data-account="${a.id}">${a.kind === "cash" ? "Count cash" : "Check balance"}</button>` : ""}</div>`;
    };
    const rows = recent.rows.slice(-6).reverse();
    main.innerHTML = `<div class="page-head"><h1>Cash flow</h1><span class="spacer"></span>
        ${can("cash.accounts") ? `<button class="btn ghost small" id="manage-acc">Accounts</button>` : ""}</div>
      ${bigButtons()}
      ${todo.map((t) => `<p class="note bad">${esc(t)}</p>`).join("")}
      <div class="money-cards">${d.accounts.filter((a) => a.active).map(card).join("")}</div>
      <div class="card section">
        <div class="month-head"><h3>Money in and out</h3>${monthPicker()}</div>
        <div class="in-out"><div><span class="muted">Money in</span><span class="money-mid in">${fmtMoney(d.money_in)}</span></div>
          <div><span class="muted">Money out</span><span class="money-mid">${fmtMoney(d.money_out)}</span></div>
          <div><span class="muted">${d.net >= 0 ? "Left over" : "Spent more than came in"}</span><span class="money-mid">${fmtMoney(Math.abs(d.net))}</span></div></div>
      </div>
      <div class="card section"><div class="month-head"><h3>Latest</h3><a href="#/cashbook" class="btn ghost small">See all →</a></div>
        ${linesTable(rows, { showAccount: true })}</div>`;
    wireButtons(main);
    wireMonthPicker(main);
    wireLines(main, rows);
    $("#manage-acc")?.addEventListener("click", manageAccounts);
  },
});

// ---------- history ----------

registerView("cashbook", {
  title: "History",
  nav: true,
  order: 8,
  perm: "cash.view",
  async load(main) {
    const m = await cashMeta();
    if (!m.accounts.length) return go("#/cash");
    const { from, to } = monthRange(cashState.month);
    const q = new URLSearchParams({ from, to, ...(cashState.account ? { account_id: cashState.account } : {}) });
    const d = await api(`/cash/ledger?${q}`);
    const one = !!cashState.account;
    const rows = [...d.rows].reverse();
    main.innerHTML = `<div class="page-head"><h1>History</h1><span class="spacer"></span><button class="btn small" data-report="sales">⬇ Cash sales report</button><button class="btn small" data-report="bankins">⬇ Bank-in report</button></div>
      ${bigButtons()}
      <div class="toolbar">
        <div class="chips">${[["", "All"], ...m.accounts.filter((a) => a.active || String(a.id) === cashState.account).map((a) => [String(a.id), a.name])]
          .map(([id, n]) => `<button class="chip ${cashState.account === id ? "active" : ""}" data-acc="${id}">${esc(n)}</button>`).join("")}</div>
        <span class="spacer"></span>${monthPicker()}
      </div>
      ${one ? `<p class="muted">Started the month with <strong>${fmtMoney(d.opening)}</strong> · now <strong>${fmtMoney(d.closing)}</strong></p>` : ""}
      ${linesTable(rows, { showAccount: !one, showBalance: one })}
      <p class="hint">Tap a line to see it, add a slip photo, change or delete it.</p>`;
    wireButtons(main);
    wireMonthPicker(main);
    wireLines(main, rows);
    $$("[data-acc]", main).forEach((b) => b.addEventListener("click", () => ((cashState.account = b.dataset.acc), route())));
    $$("[data-report]", main).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const kind = btn.dataset.report;
        const blob = await api(`/cash/report/${kind}.xlsx?month=${cashState.month}`, { blob: true });
        downloadFile(`${kind === "sales" ? "Cash sales" : "Bank-ins"} ${monthLabel(cashState.month)}.xlsx`, blob);
      })
    );
  },
});
