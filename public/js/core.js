"use strict";
// Shared helpers: API calls, formatting, dialogs, navigation and login.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  token: localStorage.getItem("ccrow.token"),
  user: null,
  settings: {},
  meta: {},
};

// ---------- API ----------

// Instant feedback on buttons: while a request started by a button click is running, that button
// shows a spinner and can't be pressed again. busy(btn, fn) does the same for a whole multi-step action.
let lastButton = null, lastButtonAt = 0;
// Print buttons use data-print instead of an inline onclick, which the page's security policy blocks.
document.addEventListener("click", (e) => {
  if (e.target.closest?.("[data-print]")) window.print();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("button");
  if (b) (lastButton = b), (lastButtonAt = Date.now());
}, true);
function markBusy(btn) {
  if (!btn) return () => {};
  const n = Number(btn.dataset.busy || 0);
  if (!n) btn.dataset.wasDisabled = btn.disabled ? "1" : "";
  btn.dataset.busy = n + 1;
  btn.classList.add("busy");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  return () => {
    const left = Number(btn.dataset.busy || 1) - 1;
    btn.dataset.busy = left;
    if (left > 0) return;
    btn.classList.remove("busy");
    btn.removeAttribute("aria-busy");
    btn.disabled = btn.dataset.wasDisabled === "1";
  };
}
async function busy(btn, fn) {
  const done = markBusy(btn);
  try {
    return await fn();
  } finally {
    done();
  }
}

async function api(path, opts = {}) {
  const btn = Date.now() - lastButtonAt < 1500 && lastButton?.isConnected && !lastButton.disabled ? lastButton : null;
  return busy(btn, () => apiCall(path, opts));
}

async function apiCall(path, { method = "GET", body, raw, headers = {}, blob = false } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...headers,
    },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== "/auth/login") {
    logout();
    throw new Error("Please log in again");
  }
  if (res.status === 204) return null;
  if (blob && res.ok) return res.blob();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const blobCache = new Map();
async function openHrFile(id) {
  const url = URL.createObjectURL(await api(`/hr-files/${id}`, { blob: true }));
  window.open(url, "_blank");
}
async function uploadHrFile(file, { employeeId, kind } = {}) {
  const q = new URLSearchParams({ ...(employeeId ? { employee_id: employeeId } : {}), kind: kind || "other" });
  return api(`/hr-files?${q}`, {
    method: "POST",
    raw: file,
    headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name || "upload") },
  });
}
async function documentUrl(id) {
  if (!blobCache.has(id)) blobCache.set(id, URL.createObjectURL(await api(`/documents/${id}`, { blob: true })));
  return blobCache.get(id);
}

// ---------- formatting ----------

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtNum = (n) => (n == null || n === "" ? "" : Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 }));
const fmtMoney = (n, dp = 2) =>
  n == null || n === "" ? "" : `RM ${Number(n).toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
const today = () => new Date().toLocaleDateString("en-CA");
const monthStart = () => today().slice(0, 8) + "01";

function fmtDate(d) {
  if (!d) return "";
  const date = new Date(String(d).length === 10 ? `${d}T00:00:00` : d);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
function fmtDateTime(d) {
  return d ? new Date(d).toLocaleString(undefined, { day: "numeric", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
}
function daysUntil(dateStr) {
  const t = new Date();
  t.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${dateStr}T00:00:00`) - t) / 86400000);
}
const label = (s) => String(s ?? "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const can = (perm) => !!state.user?.permissions?.includes(perm);
const options = (list, selected, { blank } = {}) =>
  (blank !== undefined ? `<option value="">${esc(blank)}</option>` : "") +
  list
    .map((o) => {
      const [value, text] = Array.isArray(o) ? o : typeof o === "object" ? [o.id, o.name] : [o, o];
      return `<option value="${esc(value)}" ${String(value) === String(selected ?? "") ? "selected" : ""}>${esc(text)}</option>`;
    })
    .join("");

let toastTimer;
function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), isError ? 6000 : 2500);
}

function showFormError(form, message) {
  const el = $(".error", form);
  if (!el) return toast(message, true);
  el.textContent = message || "";
  el.hidden = !message;
}

function downloadFile(name, content, type = "text/csv") {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function toCsv(columns, rows) {
  const cell = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map((c) => cell(c[1])).join(","), ...rows.map((r) => columns.map((c) => cell(r[c[0]])).join(","))].join("\n");
}

// ---------- dialog ----------

/**
 * openDialog({ title, body, submitLabel, wide, onSubmit(form) => false to keep open, actions: [{label, cls, onClick(form)}] })
 */
function openDialog({ title, body, submitLabel = "Save", wide = false, onSubmit, actions = [], cancelLabel = "Cancel" }) {
  const dlg = $("#dialog");
  dlg.classList.toggle("wide", wide);
  $("#dialog-body").innerHTML = `<form class="dialog-form" method="dialog">
    <h2>${esc(title)}</h2>
    ${body}
    <p class="error" hidden></p>
    <div class="dialog-actions">
      ${actions.map((a, i) => `<button type="button" class="btn ${a.cls || "ghost"}" data-extra="${i}">${esc(a.label)}</button>`).join("")}
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-close>${esc(cancelLabel)}</button>
      ${onSubmit ? `<button type="submit" class="btn primary">${esc(submitLabel)}</button>` : ""}
    </div>
  </form>`;
  const form = $("form", dlg);
  $("[data-close]", form).addEventListener("click", () => dlg.close());
  $$("[data-extra]", form).forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        const r = await actions[Number(b.dataset.extra)].onClick(form);
        if (r !== false) dlg.close();
      } catch (ex) {
        showFormError(form, ex.message);
      }
    })
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("button[type=submit]", form);
    const done = markBusy(btn);
    try {
      const r = await onSubmit(form);
      if (r !== false) dlg.close();
    } catch (ex) {
      showFormError(form, ex.message);
    } finally {
      done();
    }
  });
  dlg.showModal();
  const first = $("input:not([type=hidden]):not([type=radio]):not([type=checkbox]), select, textarea", form);
  if (first && !("ontouchstart" in window)) first.focus();
  return form;
}

function confirmDialog(title, message, { okLabel = "Yes", input = null } = {}) {
  return new Promise((resolve) => {
    let done = false;
    openDialog({
      title,
      body: `<p>${esc(message)}</p>${input ? `<label>${esc(input)} <input name="answer" required /></label>` : ""}`,
      submitLabel: okLabel,
      onSubmit: (form) => {
        done = true;
        resolve(input ? form.answer.value : true);
      },
    });
    $("#dialog").addEventListener("close", () => !done && resolve(false), { once: true });
  });
}

// ---------- navigation ----------

const views = {};
const NAV_ORDER = [];
function registerView(name, def) {
  views[name] = def;
  if (def.nav) {
    NAV_ORDER.push(name);
    NAV_ORDER.sort((a, b) => (views[a].order || 50) - (views[b].order || 50));
  }
}

function visible(name) {
  const v = views[name];
  return v && (!v.perm || (typeof v.perm === "function" ? v.perm() : [].concat(v.perm).some(can)));
}

// The sidebar shows only four groups; each group's pages are tabs along the top.
const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/>',
  stock: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>',
  team: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.2c2.9.2 5 2.6 5 5.8"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  cash: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.5v5M18 9.5v5"/>',
  supply: '<path d="M6 8h12l-1.5 13h-9z"/><path d="M4.5 8h15M7.5 8c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M12 4l1.5-2.5"/>',
  business: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/>',
};
const svgIcon = (name) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const GROUPS = [
  { key: "home", title: "Home", views: [["dashboard", "Overview"], ["me", "My work"]] },
  { key: "stock", title: "Stock", views: [["stock", "Items"], ["menu", "Recipes"], ["counts", "Counts"], ["history", "History"], ["purchasing", "Purchasing"], ["suppliers", "Suppliers"], ["stockreports", "Reports"]] },
  { key: "team", title: "Team", views: [["staff", "Staff"], ["roster", "Roster"], ["payroll", "Payroll"], ["ops", "Daily operations"], ["eotm", "Employee of the Month"], ["teamreports", "Reports"]] },
  { key: "business", title: "Business", views: [["invoices", "Invoices & expenses"], ["customers", "Customers"], ["bizreports", "Reports"]] },
  { key: "cash", title: "Cash flow", views: [["cash", "Overview"], ["cashbook", "History"]] },
  { key: "supply", title: "Cup supply", views: [["supply", "Overview"], ["supplyorders", "Orders"], ["supplyshops", "Shops"], ["supplyprices", "Cups & prices"], ["supplyreport", "Monthly report"]] },
  { key: "settings", title: "Settings", bottom: true, views: [["settings", "Settings"], ["users", "Users"], ["audit", "Audit log"]] },
];
const groupOf = (name) => GROUPS.find((g) => g.views.some(([v]) => v === name));
const groupViews = (g) => g.views.filter(([v]) => visible(v));

function renderNav() {
  const links = (bottom) =>
    GROUPS.filter((g) => !!g.bottom === bottom && groupViews(g).length)
      .map((g) => `<a href="#/${groupViews(g)[0][0]}" data-group="${g.key}">${svgIcon(g.key)}<span>${esc(g.title)}</span></a>`)
      .join("");
  $("#nav").innerHTML = links(false);
  $("#nav-bottom").innerHTML = links(true);
}

let currentView = null;
async function route() {
  if (!state.user) return;
  const [name, ...params] = location.hash.replace(/^#\/?/, "").split("/");
  const fallback = GROUPS.flatMap(groupViews).map(([v]) => v)[0] || NAV_ORDER.find(visible);
  const viewName = visible(name) ? name : fallback;
  if (viewName !== name) {
    location.replace(`#/${viewName}`);
    return;
  }
  const group = groupOf(viewName);
  $$("#nav a, #nav-bottom a").forEach((a) => a.classList.toggle("active", a.dataset.group === group?.key));
  const tabs = group ? groupViews(group) : [];
  $("#tabs").innerHTML = tabs.map(([v, t]) => `<a href="#/${v}" class="${v === viewName ? "active" : ""}">${esc(t)}</a>`).join("");
  $("#tabs").hidden = tabs.length < 2;
  $("#group-title").textContent = group?.title || views[viewName].title;
  const main = $("#view");
  if (currentView !== viewName || !params.length) main.innerHTML = `<p class="muted loading">Loading…</p>`;
  currentView = viewName;
  try {
    await views[viewName].load(main, params.map(decodeURIComponent));
  } catch (ex) {
    main.innerHTML = `<div class="card"><p class="error">${esc(ex.message)}</p></div>`;
  }
}
window.addEventListener("hashchange", route);
const go = (hash) => (location.hash === hash ? route() : (location.hash = hash));

// ---------- auth ----------

// Business name (page title) and company name under the logo, on the login page and in the sidebar.
function setBrand({ company_name, legal_name } = {}) {
  const name = company_name || "Cheevit Cheeva";
  $$(".company-name").forEach((el) => (el.textContent = name));
  $$(".brand-logo").forEach((el) => (el.alt = name));
  const legal = legal_name ?? "Forsee Joy Sdn Bhd";
  $$(".legal-name").forEach((el) => {
    el.textContent = legal;
    el.hidden = !legal;
  });
}

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem("ccrow.token");
  $("#app-view").hidden = true;
  $("#welcome-view").hidden = true;
  $("#login-view").hidden = false;
}

async function enterApp(user) {
  state.user = user;
  // Welcome screen with the greeting while the app loads (shown at least ~0.9s so it can be read).
  const welcome = $("#welcome-view");
  const shownAt = Date.now();
  $("#login-view").hidden = true;
  welcome.hidden = false;
  $("#whoami").textContent = user.full_name || user.username;
  $("#whorole").textContent = user.role_label;
  try {
    const [reportList, settings, stockMeta, invMeta] = await Promise.all([
      api("/reports").catch(() => []),
      api("/settings"),
      api("/meta/stock"),
      api("/meta/invoices"),
    ]);
    state.reportList = reportList;
    state.settings = settings;
    state.meta = { ...stockMeta, ...invMeta };
    setBrand(settings);
    document.title = settings.company_name || "Cheevit Cheeva";
  } catch (ex) {
    toast(ex.message, true);
  }
  renderNav();
  await new Promise((r) => setTimeout(r, Math.max(0, 900 - (Date.now() - shownAt))));
  $("#login-view").hidden = true;
  welcome.hidden = true;
  $("#app-view").hidden = false;
  route();
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const err = $("#login-error");
  err.hidden = true;
  try {
    const { token, user } = await api("/auth/login", {
      method: "POST",
      body: { username: form.username.value, password: form.password.value },
    });
    state.token = token;
    localStorage.setItem("ccrow.token", token);
    form.reset();
    enterApp(user);
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  }
});

$("#logout").addEventListener("click", logout);

// On phones the sidebar is a bottom bar, so password and log out sit behind an Account button.
$("#m-account").addEventListener("click", () =>
  openDialog({
    title: state.user.full_name || state.user.username,
    body: `<p class="muted">${esc(state.user.role_label || "")}</p>`,
    cancelLabel: "Close",
    actions: [
      { label: "Change password", onClick: () => (setTimeout(() => $("#change-password").click()), true) },
      { label: "Log out", cls: "danger", onClick: () => (logout(), true) },
    ],
  })
);

$("#change-password").addEventListener("click", () =>
  openDialog({
    title: "Change password",
    body: `<label>Current password <input name="currentPassword" type="password" autocomplete="current-password" required /></label>
           <label>New password <input name="newPassword" type="password" minlength="8" autocomplete="new-password" required /></label>`,
    onSubmit: async (form) => {
      const out = await api("/auth/password", { method: "POST", body: { currentPassword: form.currentPassword.value, newPassword: form.newPassword.value } });
      // The server signs out every other device; this one gets a fresh login.
      if (out?.token) localStorage.setItem("ccrow.token", (state.token = out.token));
      toast("Password changed. Other devices have been signed out.");
    },
  })
);

// Small reusable pieces for list pages.
function tableHtml(columns, rows, { empty = "Nothing here yet.", rowAttrs = () => "", totals } = {}) {
  const cell = (c, r) => {
    const v = r[c[0]];
    switch (c[2]) {
      case "num": return `<td class="num">${fmtNum(v)}</td>`;
      case "money": return `<td class="num">${v == null ? "" : fmtMoney(v)}</td>`;
      case "money4": return `<td class="num">${v == null ? "" : fmtMoney(v, 4)}</td>`;
      case "date": return `<td>${fmtDate(v)}</td>`;
      case "datetime": return `<td>${fmtDateTime(v)}</td>`;
      case "html": return `<td>${v ?? ""}</td>`;
      case "numhtml": return `<td class="num">${v ?? ""}</td>`;
      default: return `<td>${esc(c[3] ? c[3](v, r) : v)}</td>`;
    }
  };
  if (!rows.length) return `<div class="table-wrap"><p class="empty">${esc(empty)}</p></div>`;
  return `<div class="table-wrap"><table>
    <thead><tr>${columns.map((c) => `<th class="${["num", "numhtml", "money", "money4"].includes(c[2]) ? "num" : ""}">${esc(c[1])}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r) => `<tr ${rowAttrs(r)}>${columns.map((c) => cell(c, r)).join("")}</tr>`).join("")}</tbody>
    ${totals ? `<tfoot><tr>${columns.map((c, i) => (c[0] in totals ? `<td class="num"><strong>${["money", "money4"].includes(c[2]) ? fmtMoney(totals[c[0]]) : fmtNum(totals[c[0]])}</strong></td>` : `<td>${i === 0 ? "<strong>Total</strong>" : ""}</td>`)).join("")}</tr></tfoot>` : ""}
  </table></div>`;
}

const badge = (text, cls = "") => `<span class="badge ${cls}">${esc(text)}</span>`;
