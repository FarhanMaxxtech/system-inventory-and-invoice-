"use strict";
// Invoices & expenses: scan/upload, OCR review, approval, posting to stock and payments.

const INV_STATUS = {
  review: ["To review", "warn"],
  pending_approval: ["Awaiting approval", "warn"],
  posted: ["Posted", "ok"],
  rejected: ["Rejected", "bad"],
  void: ["Void", ""],
};
const PAY_STATUS = { unpaid: ["Unpaid", "warn"], partial: ["Part paid", "warn"], paid: ["Paid", "ok"] };
const KIND_LABELS = { invoice: "Supplier invoice", receipt: "Receipt (paid already)", bill: "Bill (rent, utilities…)", credit_note: "Credit note" };
const METHOD_LABELS = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque", ewallet: "E-wallet", other: "Other" };
const invoiceStatusText = (s) => INV_STATUS[s]?.[0] || s;

function invoiceStatusBadges(v) {
  let html = badge(...INV_STATUS[v.status]);
  if (v.status === "posted" && v.payment_status) html += " " + badge(...PAY_STATUS[v.payment_status]);
  if (v.overdue) html += " " + badge("Overdue", "bad");
  return html;
}

registerView("invoices", {
  title: "Invoices & expenses",
  icon: "🧾",
  nav: true,
  order: 4,
  perm: "invoices.view",
  async load(main, [id]) {
    if (id === "new") return loadUpload(main);
    if (id) return loadInvoiceReview(main, Number(id));
    return loadInvoiceList(main);
  },
});

const invList = { tab: "review", q: "" };

async function loadInvoiceList(main) {
  const tabs = [
    ["review", "To review", { status: "review" }],
    ["pending_approval", "Awaiting approval", { status: "pending_approval" }],
    ...(can("payments.view")
      ? [["unpaid", "Unpaid", { payment: "unpaid", status: "posted" }], ["overdue", "Overdue", { payment: "overdue", status: "posted" }]]
      : []),
    ["all", "All", {}],
  ];
  main.innerHTML = `<div class="page-head"><h1>Invoices & expenses</h1><span class="spacer"></span>
      ${can("invoices.edit") ? `<button class="btn" id="inv-manual">+ Enter without a file</button><a class="btn primary" href="#/invoices/new">📷 Scan / upload</a>` : ""}</div>
    <div class="chips" id="inv-tabs">${tabs.map(([k, l]) => `<button class="chip ${invList.tab === k ? "active" : ""}" data-tab="${k}">${l}</button>`).join("")}</div>
    <div class="toolbar"><input type="search" id="inv-q" placeholder="Search supplier, invoice no, notes…" value="${esc(invList.q)}" />
      <label class="inline">From <input type="date" id="inv-from" /></label><label class="inline">To <input type="date" id="inv-to" /></label></div>
    <div id="inv-table"></div><div id="inv-bulk" class="bulk-bar" hidden></div>`;
  const load = async () => {
    const [, , filter] = tabs.find((t) => t[0] === invList.tab);
    const qs = new URLSearchParams({ ...filter, ...(invList.q ? { q: invList.q } : {}), ...($("#inv-from").value ? { from: $("#inv-from").value } : {}), ...($("#inv-to").value ? { to: $("#inv-to").value } : {}) });
    const rows = await api(`/invoices?${qs}`);
    const total = rows.filter((r) => r.status === "posted").reduce((s, r) => s + (r.kind === "credit_note" ? -r.balance : r.balance), 0);
    $("#inv-table").innerHTML =
      tableHtml(
        [...(rows.some(bulkAction) ? [["pick", "", "html"]] : []), ["link", "Invoice", "html"], ["supplier_name", "Supplier"], ["invoice_date", "Date", "date"], ["due_date", "Due", "date"], ["category", "Category"],
          ["status_html", "Status", "html"], ["total_txt", "Total", "html"], ...(can("payments.view") ? [["balance", "Balance", "money"]] : [])],
        rows.map((v) => ({
          ...v,
          pick: bulkAction(v) ? `<label class="pick"><input type="checkbox" data-pick="${v.id}" aria-label="Select ${esc(v.invoice_no || "#" + v.id)}" /></label>` : "",
          link: `<a href="#/invoices/${v.id}">${esc(v.invoice_no || "(no number)")}</a><div class="sub">${esc(KIND_LABELS[v.kind])} · #${v.id}${v.files ? ` · 📎${v.files}` : ""}</div>`,
          status_html: invoiceStatusBadges(v),
          total_txt: `<span class="num-cell">${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.total)}</span>`,
          balance: v.status === "posted" ? v.balance : null,
        })),
        { empty: invList.tab === "review" ? "Nothing waiting for review." : "No invoices here." }
      ) + (["unpaid", "overdue"].includes(invList.tab) && rows.length ? `<p class="right"><strong>Outstanding: ${fmtMoney(total)}</strong></p>` : "");
    setupBulkBar(rows, load);
  };
  $$("#inv-tabs .chip").forEach((b) =>
    b.addEventListener("click", () => {
      invList.tab = b.dataset.tab;
      $$("#inv-tabs .chip").forEach((x) => x.classList.toggle("active", x === b));
      load();
    })
  );
  let t;
  $("#inv-q").addEventListener("input", (e) => {
    invList.q = e.target.value;
    clearTimeout(t);
    t = setTimeout(load, 300);
  });
  $("#inv-from").addEventListener("change", load);
  $("#inv-to").addEventListener("change", load);
  $("#inv-manual")?.addEventListener("click", async () => {
    const inv = await api("/invoices", { method: "POST", body: { kind: "bill", invoice_date: today() } });
    go(`#/invoices/${inv.id}`);
  });
  await load();
}

// ---------- several invoices at once ----------

// What the tick box on an invoice is for: approving it, recording its payment, or nothing.
function bulkAction(v) {
  if (["review", "pending_approval"].includes(v.status)) return can("invoices.approve") ? "approve" : null;
  return v.status === "posted" && v.balance > 0 && can("payments.edit") ? "pay" : null;
}
const invoiceName = (v) => `${v.supplier_name || "No supplier"} · ${v.invoice_no || "#" + v.id}`;
// Credit notes count the other way: they reduce what is owed.
const sumOwed = (rows, key) => rows.reduce((s, v) => s + (v.kind === "credit_note" ? -v[key] : v[key]), 0);

function setupBulkBar(rows, reload) {
  const bar = $("#inv-bulk");
  const picks = $$("#inv-table [data-pick]");
  bar.hidden = true;
  if (!picks.length) return;
  $("#inv-table th").innerHTML = `<label class="pick"><input type="checkbox" aria-label="Select all" /></label>`;
  const all = $("#inv-table th input");
  const refresh = () => {
    const ids = new Set(picks.filter((p) => p.checked).map((p) => Number(p.dataset.pick)));
    const chosen = rows.filter((v) => ids.has(v.id));
    const toApprove = chosen.filter((v) => bulkAction(v) === "approve");
    const toPay = chosen.filter((v) => bulkAction(v) === "pay");
    all.checked = chosen.length === picks.length;
    all.indeterminate = chosen.length > 0 && !all.checked;
    bar.hidden = !chosen.length;
    bar.innerHTML = `<strong>${chosen.length} selected</strong><button class="btn ghost small" data-b="clear">Clear</button><span class="spacer"></span>
      ${toApprove.length ? `<button class="btn primary" data-b="approve">Approve ${toApprove.length}</button>` : ""}
      ${toPay.length ? `<button class="btn primary" data-b="pay">Mark ${toPay.length} paid</button>` : ""}`;
    $("[data-b=clear]", bar).addEventListener("click", () => {
      picks.forEach((p) => (p.checked = false));
      refresh();
    });
    $("[data-b=approve]", bar)?.addEventListener("click", (e) => bulkApproveDialog(toApprove, reload, e.currentTarget));
    $("[data-b=pay]", bar)?.addEventListener("click", () => bulkPayDialog(toPay, reload));
  };
  picks.forEach((p) => p.addEventListener("change", refresh));
  all.addEventListener("change", () => {
    picks.forEach((p) => (p.checked = all.checked));
    refresh();
  });
}

const bulkPayFields = () => `<div class="row"><label>Date paid <input type="date" name="paid_on" value="${today()}" required /></label>
    <label>Method <select name="method">${options(Object.entries(METHOD_LABELS), "bank_transfer")}</select></label></div>
  <label>Reference (optional, saved on each one) <input name="reference" placeholder="e.g. bank ref" /></label>`;
const bulkPayment = (f) => ({ paid_on: f.paid_on.value, method: f.method.value, reference: f.reference.value });

const payInFull = (v, payment) => api(`/invoices/${v.id}/payments`, { method: "POST", body: { ...payment, amount: v.balance } });

// Runs one invoice after another, so one that fails doesn't stop the rest, then says what happened.
async function runBulk(form, list, step, doneText, reload) {
  const failed = [];
  for (const [i, v] of list.entries()) {
    $(".bulk-progress", form).textContent = `Working on ${i + 1} of ${list.length}…`;
    try {
      await step(v);
    } catch (ex) {
      failed.push({ v, message: ex.message });
    }
  }
  const dlg = $("#dialog");
  if (form.isConnected) dlg.close();
  const ok = list.length - failed.length;
  if (!failed.length) toast(`${ok} ${ok === 1 ? "invoice" : "invoices"} ${doneText}`);
  else if (dlg.open) toast(`${ok} ${doneText}, ${failed.length} not done`, true);
  else {
    openDialog({
      title: `${ok} ${doneText}, ${failed.length} not done`,
      body: `<ul class="bulk-list">${failed.map(({ v, message }) => `<li><a href="#/invoices/${v.id}">${esc(invoiceName(v))}</a><div class="sub neg">${esc(message)}</div></li>`).join("")}</ul>`,
      cancelLabel: "Close",
    });
    $$(".bulk-list a", dlg).forEach((a) => a.addEventListener("click", () => dlg.close()));
  }
  // The person may have moved to another page while this ran.
  if ($("#inv-bulk")) await reload();
}

async function bulkApproveDialog(chosen, reload, btn) {
  // The list doesn't carry the checks shown on each invoice's own page, so fetch them first.
  const list = [];
  try {
    await busy(btn, async () => {
      for (let i = 0; i < chosen.length; i += 5) {
        list.push(...(await Promise.all(chosen.slice(i, i + 5).map((v) => api(`/invoices/${v.id}`)))));
      }
    });
  } catch (ex) {
    return toast(ex.message, true);
  }
  for (const v of list) {
    const missing = v.checks.filter((c) => /^(Supplier|Invoice date|Total) is missing$/.test(c));
    v.blocked = missing.length ? missing.join(". ") : v.duplicates.length && !v.duplicate_ok ? "Possible duplicate. Open it to check first" : "";
    // Amounts that don't add up are often a misread scan, so those start unticked.
    v.wrongSum = v.checks.some((c) => /^Lines add up to|does not equal the total$/.test(c));
  }
  const chosenIn = (f) => list.filter((v) => !v.blocked && f.querySelector(`[data-inv="${v.id}"]`).checked);
  const form = openDialog({
    title: "Approve invoices",
    wide: true,
    submitLabel: "Approve",
    body: `<ul class="bulk-list">${list
      .map((v) => `<li><label class="check"><input type="checkbox" data-inv="${v.id}" ${v.blocked ? "disabled" : v.wrongSum ? "" : "checked"} />
        <span class="grow">${esc(invoiceName(v))}<span class="sub">${fmtDate(v.invoice_date)}${v.receive_stock && !v.stock_already_received && v.kind !== "credit_note" ? " · adds to stock" : ""}</span></span>
        <strong>${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.total)}</strong></label>
        ${v.blocked ? `<div class="sub neg">Can't approve here: ${esc(v.blocked)}</div>` : v.checks.length ? `<div class="sub warn">${v.checks.map(esc).join(" · ")}</div>` : ""}</li>`)
      .join("")}</ul>
      <p class="right"><strong data-sum></strong></p>
      ${can("payments.edit") ? `<label class="check"><input type="checkbox" name="also_pay" /> Also mark them as paid in full</label><div data-pay hidden>${bulkPayFields()}</div>` : ""}
      <p class="muted bulk-progress"></p>`,
    onSubmit: async (f) => {
      const go = chosenIn(f);
      if (!go.length) throw new Error("Tick at least one invoice");
      const payment = f.also_pay?.checked ? bulkPayment(f) : null;
      await runBulk(f, go, async (v) => {
        const posted = await api(`/invoices/${v.id}/approve`, { method: "POST" });
        // Receipts are recorded as paid when they are approved, so there may be nothing left to pay.
        if (!payment || !(posted.balance > 0)) return;
        await payInFull(posted, payment).catch((ex) => {
          throw new Error(`Approved, but not marked paid: ${ex.message}`);
        });
      }, payment ? "approved and paid" : "approved", reload);
      return false;
    },
  });
  const refresh = () => {
    const go = chosenIn(form);
    $("[data-sum]", form).textContent = `${go.length} to approve · ${fmtMoney(sumOwed(go, "total"))}`;
    if (form.also_pay) {
      $("[data-pay]", form).hidden = !form.also_pay.checked;
      $("button[type=submit]", form).textContent = form.also_pay.checked ? "Approve & mark paid" : "Approve";
    }
  };
  form.addEventListener("change", refresh);
  refresh();
}

function bulkPayDialog(list, reload) {
  openDialog({
    title: `Mark ${list.length} ${list.length === 1 ? "invoice" : "invoices"} paid`,
    submitLabel: "Mark paid",
    body: `<ul class="bulk-list">${list
      .map((v) => `<li class="bulk-row"><span class="grow">${esc(invoiceName(v))}${v.paid > 0 ? `<span class="sub">Part paid, this pays the rest</span>` : ""}</span><strong>${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.balance)}</strong></li>`)
      .join("")}</ul>
      <p class="right"><strong>Total ${fmtMoney(sumOwed(list, "balance"))}</strong></p>
      ${bulkPayFields()}<p class="muted bulk-progress"></p>`,
    onSubmit: async (f) => {
      const payment = bulkPayment(f);
      await runBulk(f, list, (v) => payInFull(v, payment), "marked paid", reload);
      return false;
    },
  });
}

// ---------- upload & OCR ----------

async function uploadFile(blobOrFile, filename) {
  return api("/documents", {
    method: "POST",
    raw: blobOrFile,
    headers: { "Content-Type": blobOrFile.type || "application/octet-stream", "X-Filename": encodeURIComponent(filename || blobOrFile.name || "upload") },
  });
}

async function loadUpload(main) {
  const pages = []; // { file, rotate, enhance, url }
  main.innerHTML = `<div class="page-head"><a href="#/invoices" class="btn ghost small">← Invoices</a><h1>Scan or upload</h1></div>
    <div class="card upload-card">
      <div class="drop" id="drop">
        <p><strong>Take a photo of the invoice, or choose files.</strong><br><span class="muted">PDF, JPG or PNG. Several files at once is fine.</span></p>
        <div class="row-btns">
          <label class="btn primary big">📷 Take photo<input type="file" accept="image/*" capture="environment" id="cam" hidden /></label>
          <label class="btn big">📁 Choose files<input type="file" accept="image/*,application/pdf" multiple id="files" hidden /></label>
        </div>
        <p class="muted small-print">Tip: lay the paper flat, fill the frame, and avoid shadows. Add each page of a long invoice.</p>
      </div>
      <div id="pages" class="pages"></div>
      <div id="upload-opts" hidden>
        <div class="row">
          <label>What is it? <select id="up-kind">${options(Object.entries(KIND_LABELS), "invoice")}</select></label>
          <label>These files are <select id="up-group"><option value="one">Pages of ONE invoice</option><option value="many">SEPARATE invoices (one per file)</option></select></label>
        </div>
        <div class="dialog-actions"><span class="spacer"></span><button class="btn primary big" id="up-go">Read & continue →</button></div>
      </div>
      <div id="up-progress" class="progress" hidden><div class="bar"><span></span></div><p class="muted" id="up-status"></p></div>
    </div>`;

  const renderPages = () => {
    $("#pages").innerHTML = pages
      .map(
        (p, i) => `<div class="page-thumb" data-i="${i}">
        ${isImage(p.file) ? `<img src="${p.url}" style="transform: rotate(${p.rotate}deg)" alt="" />` : `<div class="pdf-icon">PDF</div>`}
        <div class="thumb-name">${i + 1}. ${esc(p.file.name)}</div>
        <div class="thumb-actions">
          ${isImage(p.file) ? `<button class="btn small ghost" data-a="rot" title="Rotate">↻</button>
          <label class="check small"><input type="checkbox" data-a="enh" ${p.enhance ? "checked" : ""}/> Boost contrast</label>` : ""}
          <button class="btn small ghost" data-a="up" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
          <button class="btn small ghost danger" data-a="del" title="Remove">✕</button>
        </div></div>`
      )
      .join("");
    $("#upload-opts").hidden = !pages.length;
    $("#up-group").closest("label").hidden = pages.length < 2;
  };
  const add = (files) => {
    for (const f of files) {
      if (!isImage(f) && !isPdf(f) && !/hei[cf]/.test(f.type)) {
        toast(`${f.name}: please use PDF, JPG or PNG`, true);
        continue;
      }
      pages.push({ file: f, rotate: 0, enhance: false, url: isImage(f) ? URL.createObjectURL(f) : null });
    }
    renderPages();
  };
  $("#cam").addEventListener("change", (e) => (add(e.target.files), (e.target.value = "")));
  $("#files").addEventListener("change", (e) => (add(e.target.files), (e.target.value = "")));
  const drop = $("#drop");
  drop.addEventListener("dragover", (e) => (e.preventDefault(), drop.classList.add("over")));
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    add(e.dataTransfer.files);
  });
  $("#pages").addEventListener("click", (e) => {
    const b = e.target.closest("[data-a]");
    if (!b || b.tagName === "INPUT") return;
    const i = Number(b.closest(".page-thumb").dataset.i);
    if (b.dataset.a === "rot") pages[i].rotate = (pages[i].rotate + 90) % 360;
    if (b.dataset.a === "del") pages.splice(i, 1);
    if (b.dataset.a === "up" && i > 0) [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]];
    renderPages();
  });
  $("#pages").addEventListener("change", (e) => {
    if (e.target.dataset.a === "enh") pages[Number(e.target.closest(".page-thumb").dataset.i)].enhance = e.target.checked;
  });

  $("#up-go").addEventListener("click", async () => {
    const btn = $("#up-go");
    btn.disabled = true;
    $("#up-progress").hidden = false;
    const status = (msg, pct) => {
      $("#up-status").textContent = msg;
      if (pct != null) $("#up-progress .bar span").style.width = `${Math.round(pct)}%`;
    };
    try {
      const kind = $("#up-kind").value;
      const groups = $("#up-group").value === "many" ? pages.map((p) => [p]) : [pages];
      const [suppliers] = await Promise.all([api("/suppliers")]);
      const created = [];
      for (const [gi, group] of groups.entries()) {
        const docIds = [];
        let combined = { lines: [], text: "", confs: [] };
        for (const [pi, p] of group.entries()) {
          const stepBase = ((gi * group.length + pi) / (groups.length * group.length)) * 100;
          status(`Preparing ${p.file.name}…`, stepBase);
          let canvas = null;
          let uploadBlob = p.file;
          if (isImage(p.file)) {
            const prepared = await prepareImage(p.file, { rotate: p.rotate, enhance: false });
            uploadBlob = prepared.blob;
            canvas = p.enhance ? (await prepareImage(p.file, { rotate: p.rotate, enhance: true })).canvas : prepared.canvas;
          }
          status(`Uploading ${p.file.name}…`);
          const doc = await uploadFile(uploadBlob, p.file.name.replace(/\.(png|webp|heic|heif)$/i, ".jpg"));
          docIds.push(doc.id);
          if (doc.same_file_invoices?.length) toast(`${p.file.name} was uploaded before (invoice #${doc.same_file_invoices.join(", #")})`, true);
          if (pi < 3 && (canvas || isPdf(p.file))) {
            status(`Reading text from ${p.file.name}… (first time can take a minute)`);
            try {
              const r = await readDocumentText(p.file, {
                canvas,
                onProgress: (m) => m.status === "recognizing text" && status(`Reading text from ${p.file.name}… ${Math.round(m.progress * 100)}%`),
              });
              combined.lines.push(...r.lines);
              combined.text += r.text + "\n";
              combined.confs.push(r.confidence);
              combined.source = r.source;
            } catch (ex) {
              toast(`Couldn't read text: ${ex.message}. You can type the details in.`, true);
            }
          }
        }
        const confidence = combined.confs.length ? Math.round(combined.confs.reduce((a, b) => a + b, 0) / combined.confs.length) : null;
        const parsed = combined.lines.length ? parseInvoiceText({ lines: combined.lines, confidence, source: combined.source }, suppliers) : { fields: {}, items: [] };
        const f = Object.fromEntries(Object.entries(parsed.fields).map(([k, v]) => [k, v.value]));
        let matches = [];
        if (parsed.items.length) {
          matches = await api("/invoices/match-lines", { method: "POST", body: { supplier_id: f.supplier_id || null, descriptions: parsed.items.map((i) => i.description) } }).catch(() => []);
        }
        const inv = await api("/invoices", {
          method: "POST",
          body: {
            kind, supplier_id: f.supplier_id || null, supplier_name: f.supplier_name || null, invoice_no: f.invoice_no || null, po_ref: f.po_ref || null,
            invoice_date: f.invoice_date || null, due_date: f.due_date || null, subtotal: f.subtotal ?? null, tax: f.tax ?? null, discount: f.discount ?? null, total: f.total ?? null,
            receive_stock: kind === "invoice" && matches.some(Boolean),
            category: matches.some(Boolean) ? "Ingredients" : null,
            lines: parsed.items.map((it, i) => ({ ...it, item_id: matches[i]?.item_id || null })),
            document_ids: docIds, ocr_text: combined.text || null, ocr_confidence: confidence,
            ocr_fields: { ...parsed.fields, _items: parsed.items.map((it, i) => ({ confidence: it.confidence, match: matches[i]?.how || null })), _source: combined.source || null },
          },
        });
        created.push(inv.id);
      }
      status("Done", 100);
      if (created.length === 1) go(`#/invoices/${created[0]}`);
      else {
        toast(`${created.length} invoices created. Check each one in “To review”.`);
        invList.tab = "review";
        go("#/invoices");
      }
    } catch (ex) {
      toast(ex.message, true);
      btn.disabled = false;
      $("#up-progress").hidden = true;
    }
  });
}

// ---------- review / detail ----------

async function loadInvoiceReview(main, id) {
  const [v, suppliers, items] = await Promise.all([api(`/invoices/${id}`), api("/suppliers"), api("/items")]);
  const editable = ["review", "pending_approval"].includes(v.status) && can("invoices.edit");
  const ocrF = v.ocr_fields || {};
  const ocrInfo = (key) => {
    const f = ocrF[key];
    if (!f || !editable) return "";
    const low = f.confidence < 70;
    return ` class="${low ? "ocr-low" : "ocr"}" title="Read by OCR (${f.confidence}% sure)${f.line ? ": " + esc(f.line) : ""}. Please check."`;
  };
  const ocrTag = (key) => (ocrF[key] && editable ? `<span class="ocr-tag ${ocrF[key].confidence < 70 ? "low" : ""}">${ocrF[key].confidence < 70 ? "check!" : "OCR"}</span>` : "");
  const dis = editable ? "" : "disabled";
  const cats = state.meta.categories || [];
  const supplierKnown = v.supplier_id || !v.supplier_name;

  main.innerHTML = `<div class="page-head"><a href="#/invoices" class="btn ghost small">← Invoices</a>
      <h1>${esc(v.invoice_no || KIND_LABELS[v.kind])} <span class="muted">#${v.id}</span></h1> ${invoiceStatusBadges(v)}</div>
    <div class="review">
      <div class="viewer card">
        <div class="viewer-tabs">${v.documents.map((d, i) => `<button class="chip ${i === 0 ? "active" : ""}" data-doc="${d.id}" data-mime="${esc(d.mime)}">${i + 1}. ${esc(d.filename)}</button>`).join("")}
          ${editable ? `<label class="chip add">+ Add file<input type="file" accept="image/*,application/pdf" id="add-doc" hidden /></label>` : ""}</div>
        <div id="viewer-body" class="viewer-body">${v.documents.length ? "" : `<p class="empty">No file attached.${editable ? " Use “+ Add file” to attach the invoice or receipt." : ""}</p>`}</div>
      </div>
      <form id="inv-form" class="card inv-form" autocomplete="off">
        ${v.ocr_confidence != null && editable ? `<p class="note ${v.ocr_confidence < 70 ? "bad" : ""}">Fields marked <span class="ocr-tag">OCR</span> were read from the scan (overall ${v.ocr_confidence}% sure). Compare them with the picture and correct anything wrong.</p>` : ""}
        ${v.status === "rejected" || v.status === "void" ? `<p class="note bad">${v.status === "void" ? "Voided" : "Rejected"}: ${esc(v.reject_reason || "")}</p>` : ""}
        <div class="row">
          <label>Type <select name="kind" ${dis}>${options(Object.entries(KIND_LABELS), v.kind)}</select></label>
          <label>Category <select name="category" ${v.status === "void" ? "disabled" : ""}>${options(cats, v.category, { blank: "—" })}</select></label>
        </div>
        <label>Supplier ${ocrTag("supplier_name")}
          <div class="input-row"><select name="supplier_id" ${dis}${ocrInfo("supplier_id")}>${options(suppliers.filter((s) => s.active !== false || s.id === v.supplier_id), v.supplier_id, { blank: supplierKnown ? "— choose —" : `Not in list: “${v.supplier_name}”` })}</select>
          ${editable && can("suppliers.add") ? `<button type="button" class="btn small" id="new-sup">+ New</button>` : ""}</div></label>
        <div class="row3">
          <label>Invoice no ${ocrTag("invoice_no")}<input name="invoice_no" value="${esc(v.invoice_no || "")}" ${dis}${ocrInfo("invoice_no")} /></label>
          <label>Invoice date ${ocrTag("invoice_date")}<input type="date" name="invoice_date" value="${esc(v.invoice_date || "")}" ${dis}${ocrInfo("invoice_date")} /></label>
          <label>Due date ${ocrTag("due_date")}<input type="date" name="due_date" value="${esc(v.due_date || "")}" ${dis}${ocrInfo("due_date")} placeholder="from supplier terms" /></label>
        </div>
        <div class="row3">
          <label>PO reference ${ocrTag("po_ref")}<input name="po_ref" value="${esc(v.po_ref || "")}" ${dis}${ocrInfo("po_ref")} placeholder="e.g. PO-202612-00001" /></label>
          <label>Accounting date <input type="date" name="accounting_date" value="${esc(v.accounting_date || "")}" ${dis} /></label>
          <label ${v.kind === "receipt" ? "" : "hidden"} id="paid-method">Paid by <select name="paid_method" ${dis}>${options(Object.entries(METHOD_LABELS), v.paid_method || "cash")}</select></label>
        </div>
        <h3>Lines</h3>
        <div class="table-wrap lines-wrap"><table class="lines">
          <thead><tr><th>Description</th><th>Stock item</th><th class="num">Qty</th><th>Unit</th><th class="num">Unit price</th><th class="num">Line total</th><th class="num" title="How many stock units this line adds">Adds to stock</th><th></th></tr></thead>
          <tbody id="lines-body"></tbody></table></div>
        ${editable ? `<button type="button" class="btn small" id="add-line">+ Add line</button>` : ""}
        <div class="totals">
          <label>Subtotal ${ocrTag("subtotal")}<input name="subtotal" type="number" step="0.01" value="${v.subtotal || ""}" ${dis}${ocrInfo("subtotal")} /></label>
          <label>Discount ${ocrTag("discount")}<input name="discount" type="number" step="0.01" value="${v.discount || ""}" ${dis}${ocrInfo("discount")} /></label>
          <label>Tax (SST) ${ocrTag("tax")}<input name="tax" type="number" step="0.01" value="${v.tax || ""}" ${dis}${ocrInfo("tax")} /></label>
          <label><strong>Total (RM)</strong> ${ocrTag("total")}<input name="total" type="number" step="0.01" value="${v.total || ""}" ${dis}${ocrInfo("total")} class="big-input" /></label>
        </div>
        <p class="muted small-print" id="lines-sum"></p>
        <label class="check"><input type="checkbox" name="receive_stock" ${v.receive_stock ? "checked" : ""} ${dis} /> Add the linked lines to stock when approved (leave off if the delivery was already received)</label>
        <label>Notes <textarea name="notes" rows="2" ${v.status === "void" ? "disabled" : ""}>${esc(v.notes || "")}</textarea></label>

        ${v.matching ? `<div class="card match"><strong>Matched to ${can("purchasing.view") ? `<a href="#/purchasing/po/${v.po_id}">${esc(v.matching.po_no)}</a>` : esc(v.matching.po_no)}</strong>
          ${v.matching.deliveries.length ? ` · received on ${esc(v.matching.deliveries.join(", "))}` : " · nothing received yet"}
          <table><thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">This invoice</th><th class="num">PO price</th><th class="num">Invoice price</th></tr></thead>
          <tbody>${v.matching.lines.map((m) => `<tr><td>${esc(m.item)}</td><td class="num">${fmtNum(m.ordered)}</td><td class="num">${fmtNum(m.received)}</td>
            <td class="num ${m.invoiced > (v.matching.deliveries.length ? m.received : m.ordered) + 0.001 ? "neg" : ""}">${fmtNum(m.invoiced)}</td>
            <td class="num">${m.po_price != null ? fmtMoney(m.po_price, 4) : ""}</td><td class="num">${m.inv_price != null ? fmtMoney(m.inv_price, 4) : ""}</td></tr>`).join("")}</tbody></table>
          <p class="muted small-print">Quantities in stock units.${v.stock_already_received ? " Stock was already added by the delivery, so this invoice only records the bill." : ""}</p></div>` : ""}
        ${v.checks.length && v.status !== "posted" && v.status !== "void" ? `<div class="checks"><strong>Before approving:</strong><ul>${v.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : ""}
        ${v.duplicates.length ? `<div class="checks bad"><strong>Possible duplicate:</strong><ul>${v.duplicates.map((d) => `<li><a href="#/invoices/${d.id}">#${d.id} ${esc(d.supplier_name || "")} ${esc(d.invoice_no || "")}</a> · ${fmtDate(d.invoice_date)} · ${fmtMoney(d.total)} · ${esc(invoiceStatusText(d.status))} — ${esc(d.why)}</li>`).join("")}</ul>
          ${can("invoices.approve") && ["review", "pending_approval"].includes(v.status) ? `<label class="check"><input type="checkbox" name="duplicate_ok" ${v.duplicate_ok ? "checked" : ""}/> I checked: this is NOT a duplicate</label>` : ""}</div>` : ""}

        <div class="dialog-actions wrap">
          ${["review", "pending_approval"].includes(v.status) && can("invoices.approve") ? `<button type="button" class="btn ghost danger" id="inv-reject">Reject</button>` : ""}
          ${["review", "pending_approval"].includes(v.status) && can("invoices.edit") && v.created_by === state.user.username && !v.documents.length && !v.total ? `<button type="button" class="btn ghost danger" id="inv-discard">Discard</button>` : ""}
          ${(v.status === "pending_approval" || v.status === "rejected") && can("invoices.approve") ? `<button type="button" class="btn ghost" id="inv-reopen">Back to review</button>` : ""}
          ${v.status === "posted" && can("invoices.approve") ? `<button type="button" class="btn ghost danger" id="inv-void">Void</button>` : ""}
          <span class="spacer"></span>
          ${editable || (v.status === "posted" && can("invoices.edit")) ? `<button type="submit" class="btn">Save</button>` : ""}
          ${v.status === "review" && can("invoices.edit") ? `<button type="button" class="btn primary" id="inv-submit">Checked → send for approval</button>` : ""}
          ${["review", "pending_approval"].includes(v.status) && can("invoices.approve") ? `<button type="button" class="btn primary" id="inv-approve">Approve & post</button>` : ""}
        </div>
      </form>
    </div>
    ${v.status === "posted" && can("payments.view") ? `<div class="card section"><div class="page-head"><h2>Payments</h2>${invoiceStatusBadges(v)}<span class="spacer"></span>
        <span>Paid ${fmtMoney(v.paid)} of ${fmtMoney(v.total)} · <strong>Balance ${fmtMoney(v.balance)}</strong></span>
        ${can("payments.edit") && v.balance > 0 ? `<button class="btn primary" id="add-pay">Record payment</button>` : ""}</div>
      ${tableHtml(
        [["paid_on", "Date", "date"], ["method", "Method", null, (m) => METHOD_LABELS[m] || m], ["reference", "Reference"], ["amount", "Amount", "money"], ["proof", "Proof", "html"], ["created_by", "Recorded by"], ["del", "", "html"]],
        v.payments.map((p) => ({ ...p, proof: p.document_id ? `<button class="link" data-doc-open="${p.document_id}">View</button>` : "", del: can("payments.edit") ? `<button class="btn small ghost danger" data-del-pay="${p.id}">Remove</button>` : "" })),
        { empty: "No payments yet." }
      )}</div>` : ""}
    <details class="card section"><summary>Text read from the scan</summary><pre class="ocr-text">${esc(v.ocr_text || "No text was read.")}</pre></details>
    ${can("audit.view") ? `<details class="card section" id="inv-audit"><summary>Change history</summary><div></div></details>` : ""}
    <p class="muted small-print">Created by ${esc(v.created_by || "")} ${fmtDateTime(v.created_at)}${v.verified_by ? ` · checked by ${esc(v.verified_by)}` : ""}${v.approved_by ? ` · approved by ${esc(v.approved_by)} ${fmtDateTime(v.approved_at)}` : ""}</p>`;

  // ----- viewer -----
  const showDoc = async (docId, mime) => {
    const body = $("#viewer-body");
    body.innerHTML = `<p class="muted">Loading…</p>`;
    try {
      const url = await documentUrl(docId);
      body.innerHTML = /pdf/.test(mime) ? `<iframe src="${url}" title="Invoice file"></iframe>` : `<img src="${url}" alt="Invoice scan" class="fit" />`;
      $("img", body)?.addEventListener("click", (e) => e.target.classList.toggle("fit"));
    } catch (ex) {
      body.innerHTML = `<p class="error">${esc(ex.message)}</p>`;
    }
  };
  $$(".viewer-tabs [data-doc]", main).forEach((b) =>
    b.addEventListener("click", () => {
      $$(".viewer-tabs .chip", main).forEach((x) => x.classList.toggle("active", x === b));
      showDoc(b.dataset.doc, b.dataset.mime);
    })
  );
  if (v.documents.length) showDoc(v.documents[0].id, v.documents[0].mime);
  $$("[data-doc-open]", main).forEach((b) => b.addEventListener("click", async () => window.open(await documentUrl(b.dataset.docOpen), "_blank")));

  $("#add-doc")?.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const blob = isImage(file) ? (await prepareImage(file)).blob : file;
      const doc = await uploadFile(blob, file.name);
      await api(`/invoices/${id}`, { method: "PUT", body: { document_ids: [...v.documents.map((d) => d.id), doc.id] } });
      loadInvoiceReview(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  });

  // ----- lines -----
  const itemOpts = (sel) => options(items.map((i) => [i.id, `${i.name} (${i.unit})`]), sel, { blank: "— expense only —" });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const lineRow = (l = {}) => {
    const it = itemById.get(l.item_id);
    const flag = l.price_flag ? `<span class="badge ${Math.abs(l.price_flag.change_pct) >= 25 ? "bad" : "warn"}" title="Last cost ${fmtMoney(l.price_flag.last_cost, 4)} → now ${fmtMoney(l.price_flag.new_cost, 4)} per ${esc(it?.unit || "unit")}">${l.price_flag.change_pct > 0 ? "▲" : "▼"} ${Math.abs(l.price_flag.change_pct)}%</span>` : "";
    return `<tr>
      <td><input name="description" value="${esc(l.description || "")}" ${dis} /></td>
      <td><select name="item_id" ${dis}>${itemOpts(l.item_id)}</select>${flag}</td>
      <td><input name="qty" type="number" step="0.001" class="num" value="${l.qty ?? 1}" ${dis} /></td>
      <td><input name="unit" value="${esc(l.unit || "")}" class="short" ${dis} /></td>
      <td><input name="unit_price" type="number" step="0.0001" class="num" value="${l.unit_price ?? ""}" ${dis} /></td>
      <td><input name="line_total" type="number" step="0.01" class="num" value="${l.line_total ?? ""}" ${dis} /></td>
      <td><input name="stock_qty" type="number" step="0.001" class="num" value="${l.stock_qty ?? ""}" placeholder="${l.effective_stock_qty ?? ""}" ${dis} title="Leave blank to use qty × units per purchase" /></td>
      <td>${editable ? `<button type="button" class="btn small ghost danger" data-del-line>✕</button>` : ""}</td></tr>`;
  };
  $("#lines-body").innerHTML = v.lines.map(lineRow).join("") || (editable ? lineRow() : `<tr><td colspan="8" class="muted">No lines.</td></tr>`);
  const updateSum = () => {
    const sum = $$("#lines-body tr").reduce((s, tr) => s + (Number($("[name=line_total]", tr)?.value) || 0), 0);
    $("#lines-sum").textContent = $$("#lines-body tr [name=line_total]").length ? `Lines add up to ${fmtMoney(sum)}` : "";
  };
  updateSum();
  $("#add-line")?.addEventListener("click", () => {
    $("#lines-body").insertAdjacentHTML("beforeend", lineRow());
    updateSum();
  });
  $("#lines-body").addEventListener("click", (e) => {
    if (e.target.closest("[data-del-line]")) {
      e.target.closest("tr").remove();
      updateSum();
    }
  });
  $("#lines-body").addEventListener("input", (e) => {
    const tr = e.target.closest("tr");
    if (["qty", "unit_price"].includes(e.target.name)) {
      const q = Number($("[name=qty]", tr).value);
      const p = Number($("[name=unit_price]", tr).value);
      if (q && p) $("[name=line_total]", tr).value = (Math.round(q * p * 100) / 100).toFixed(2);
    }
    if (e.target.name === "item_id") {
      const it = itemById.get(Number(e.target.value));
      if (it && !$("[name=unit]", tr).value) $("[name=unit]", tr).value = it.purchase_unit || it.unit;
    }
    updateSum();
  });

  const form = $("#inv-form");
  form.kind.addEventListener("change", () => ($("#paid-method").hidden = form.kind.value !== "receipt"));
  // Clear the OCR highlight once someone has looked at and touched the field.
  form.addEventListener("input", (e) => e.target.classList.remove("ocr", "ocr-low"));

  const collect = () => {
    const fd = new FormData(form);
    const body = {
      kind: fd.get("kind"), category: fd.get("category") || null, supplier_id: fd.get("supplier_id") || null,
      invoice_no: fd.get("invoice_no"), invoice_date: fd.get("invoice_date") || null, due_date: fd.get("due_date") || null,
      accounting_date: fd.get("accounting_date") || null, po_ref: fd.get("po_ref"), paid_method: fd.get("paid_method"),
      subtotal: fd.get("subtotal") || 0, discount: fd.get("discount") || 0, tax: fd.get("tax") || 0, total: fd.get("total") || 0,
      receive_stock: form.receive_stock.checked, notes: fd.get("notes"),
      lines: $$("#lines-body tr").filter((tr) => $("[name=description]", tr)).map((tr) => ({
        description: $("[name=description]", tr).value, item_id: $("[name=item_id]", tr).value || null, qty: $("[name=qty]", tr).value,
        unit: $("[name=unit]", tr).value, unit_price: $("[name=unit_price]", tr).value || 0, line_total: $("[name=line_total]", tr).value || null,
        stock_qty: $("[name=stock_qty]", tr).value || null,
      })),
    };
    if (!body.supplier_id && v.supplier_name && !v.supplier_id) body.supplier_name = v.supplier_name;
    if (form.duplicate_ok) body.duplicate_ok = form.duplicate_ok.checked;
    if (!editable) return { category: body.category, notes: body.notes };
    return body;
  };
  const save = () => api(`/invoices/${id}`, { method: "PUT", body: collect() });
  const act = async (fn, msg) => {
    try {
      await fn();
      if (msg) toast(msg);
      loadInvoiceReview(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    act(save, "Saved");
  });
  $("#inv-submit")?.addEventListener("click", () => act(async () => (await save(), await api(`/invoices/${id}/submit`, { method: "POST" })), "Sent for approval"));
  $("#inv-approve")?.addEventListener("click", () =>
    act(async () => {
      await save();
      const ok = await confirmDialog("Approve & post", `Post this ${KIND_LABELS[form.kind.value].toLowerCase()} for ${fmtMoney(form.total.value)}?${form.receive_stock.checked ? " Linked lines will be added to stock." : ""}`, { okLabel: "Approve & post" });
      if (!ok) throw new Error("Not approved");
      await api(`/invoices/${id}/approve`, { method: "POST", body: { duplicate_ok: form.duplicate_ok?.checked || false } });
    }, "Approved and posted")
  );
  $("#inv-reject")?.addEventListener("click", async () => {
    const reason = await confirmDialog("Reject invoice", "Why is it rejected?", { okLabel: "Reject", input: "Reason" });
    if (reason) act(() => api(`/invoices/${id}/reject`, { method: "POST", body: { reason } }), "Rejected");
  });
  $("#inv-reopen")?.addEventListener("click", () => act(() => api(`/invoices/${id}/reopen`, { method: "POST" }), "Back in review"));
  $("#inv-void")?.addEventListener("click", async () => {
    const reason = await confirmDialog("Void invoice", "Voiding reverses any stock it added. Why?", { okLabel: "Void", input: "Reason" });
    if (reason) act(() => api(`/invoices/${id}/void`, { method: "POST", body: { reason } }), "Voided");
  });
  $("#inv-discard")?.addEventListener("click", async () => {
    const reason = "Discarded empty draft";
    act(() => api(`/invoices/${id}/reject`, { method: "POST", body: { reason } }), "Discarded");
  });
  $("#new-sup")?.addEventListener("click", () =>
    openDialog({
      title: "New supplier",
      body: `<label>Name <input name="name" required value="${esc(v.supplier_id ? "" : v.supplier_name || "")}" /></label>
        <label>Payment terms (days) <input name="payment_terms_days" type="number" min="0" value="${ocrF.terms_days?.value ?? 30}" /></label>`,
      onSubmit: async (f) => {
        const s = await api("/suppliers", { method: "POST", body: { name: f.name.value, payment_terms_days: f.payment_terms_days.value } });
        await api(`/invoices/${id}`, { method: "PUT", body: { ...collect(), supplier_id: s.id } });
        loadInvoiceReview(main, id);
      },
    })
  );

  // ----- payments -----
  $("#add-pay")?.addEventListener("click", () =>
    openDialog({
      title: "Record payment",
      body: `<div class="row"><label>Date <input type="date" name="paid_on" value="${today()}" required /></label>
        <label>Amount (RM) <input type="number" name="amount" step="0.01" min="0.01" value="${v.balance.toFixed(2)}" required /></label></div>
        <div class="row"><label>Method <select name="method">${options(Object.entries(METHOD_LABELS), "bank_transfer")}</select></label>
        <label>Reference <input name="reference" placeholder="e.g. bank ref" /></label></div>
        <label>Proof of payment (optional) <input type="file" name="proof" accept="image/*,application/pdf" /></label>`,
      onSubmit: async (f) => {
        let document_id = null;
        const file = f.proof.files[0];
        if (file) document_id = (await uploadFile(isImage(file) ? (await prepareImage(file)).blob : file, file.name)).id;
        await api(`/invoices/${id}/payments`, { method: "POST", body: { paid_on: f.paid_on.value, amount: f.amount.value, method: f.method.value, reference: f.reference.value, document_id } });
        toast("Payment recorded");
        loadInvoiceReview(main, id);
      },
    })
  );
  $$("[data-del-pay]", main).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!(await confirmDialog("Remove payment", "Remove this payment record?", { okLabel: "Remove" }))) return;
      act(() => api(`/payments/${b.dataset.delPay}`, { method: "DELETE" }), "Payment removed");
    })
  );
  $("#inv-audit")?.addEventListener("toggle", async (e) => {
    if (!e.target.open) return;
    const rows = await api(`/audit?entity=invoice&entity_id=${id}`);
    $("div", e.target).innerHTML = auditTable(rows);
  });
}
