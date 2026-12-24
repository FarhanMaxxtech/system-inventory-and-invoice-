"use strict";
// Reads text from invoice photos and PDFs in the browser (Tesseract OCR + PDF.js), then guesses
// the invoice fields. Everything it finds is only a suggestion: a person checks it before saving.

const MAX_PAGES = 10;
// Longest side in pixels when reading: about 250 dots per inch for an A4 page, which small print needs.
const READ_SIZE = 3000;

const ocr = { worker: null, loading: null, pdf: null };

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load the text reader. Check the internet connection."));
    document.head.appendChild(s);
  });
}

async function ocrWorker(onProgress) {
  if (ocr.worker) return ocr.worker;
  if (!ocr.loading) {
    ocr.loading = (async () => {
      if (!window.Tesseract) await loadScript("/vendor/tesseract/tesseract.min.js");
      ocr.worker = await Tesseract.createWorker("eng", 1, {
        workerPath: "/vendor/tesseract/worker.min.js",
        corePath: "/vendor/tesseract-core",
        langPath: "/vendor/lang",
        gzip: true,
        logger: (m) => ocr.onProgress?.(m),
      });
      return ocr.worker;
    })().catch((e) => {
      ocr.loading = null;
      throw e;
    });
  }
  ocr.onProgress = onProgress;
  return ocr.loading;
}

async function pdfLib() {
  if (!ocr.pdf) {
    ocr.pdf = await import("/vendor/pdfjs/pdf.min.mjs");
    ocr.pdf.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  }
  return ocr.pdf;
}

const isImage = (file) => /^image\//.test(file.type) && !/hei[cf]/.test(file.type);
const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("This photo format can't be read here. Try JPG or PNG."));
    img.src = URL.createObjectURL(file);
  });
}

/** Resize and rotate. Returns { blob, canvas }. */
async function prepareImage(file, { rotate = 0, maxSize = 2000 } = {}) {
  const img = await loadImage(file);
  const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const turned = rotate % 180 !== 0;
  const canvas = document.createElement("canvas");
  canvas.width = turned ? h : w;
  canvas.height = turned ? w : h;
  const ctx = canvas.getContext("2d");
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  URL.revokeObjectURL(img.src);
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  return { blob, canvas };
}

/**
 * Black text on an even white background, for the text reader only (the saved picture is not changed).
 * Dividing by a heavily blurred copy removes shadows, page tint and dark corners.
 */
function evenLight(source) {
  const w = source.width, h = source.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0);
  // The paper's brightness: the brighter part of each small block, smoothed when it is scaled back up.
  const block = Math.max(16, Math.round(Math.max(w, h) / 80));
  const bw = Math.ceil(w / block), bh = Math.ceil(h / block);
  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const grey = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; j < grey.length; i += 4, j++) grey[j] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  const paper = new Float32Array(bw * bh);
  const hist = new Uint32Array(256);
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      hist.fill(0);
      let n = 0;
      for (let y = by * block; y < Math.min(h, (by + 1) * block); y += 2)
        for (let x = bx * block; x < Math.min(w, (bx + 1) * block); x += 2) hist[grey[y * w + x]]++, n++;
      let left = n * 0.2, v = 255;
      while (v > 0 && (left -= hist[v]) > 0) v--;
      paper[by * bw + bx] = Math.max(30, v);
    }
  for (let y = 0; y < h; y++) {
    const fy = Math.min(bh - 1, Math.max(0, y / block - 0.5)), y0 = Math.floor(fy), y1 = Math.min(bh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(bw - 1, Math.max(0, x / block - 0.5)), x0 = Math.floor(fx), x1 = Math.min(bw - 1, x0 + 1), tx = fx - x0;
      const bg = (paper[y0 * bw + x0] * (1 - tx) + paper[y0 * bw + x1] * tx) * (1 - ty) + (paper[y1 * bw + x0] * (1 - tx) + paper[y1 * bw + x1] * tx) * ty;
      const j = y * w + x;
      // Anything close to paper white becomes white, so grain and faint stains disappear.
      const v = Math.min(255, Math.max(0, (grey[j] / bg - 0.35) * 460));
      px[j * 4] = px[j * 4 + 1] = px[j * 4 + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** Returns { text, confidence (0-100), lines: [{ text, confidence }], source } */
async function readDocumentText(file, { canvas, onProgress } = {}) {
  if (isPdf(file)) {
    const pdfjs = await pdfLib();
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const lines = [];
    for (let p = 1; p <= Math.min(doc.numPages, MAX_PAGES); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      // Group text pieces into lines by their vertical position.
      const rows = new Map();
      for (const it of content.items) {
        if (!it.str.trim()) continue;
        const y = Math.round(it.transform[5] / 3);
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push(it);
      }
      [...rows.entries()]
        .sort((a, b) => b[0] - a[0])
        .forEach(([, parts]) => lines.push({ text: parts.sort((a, b) => a.transform[4] - b.transform[4]).map((x) => x.str).join("  ").replace(/\s{3,}/g, "  "), confidence: 99 }));
    }
    if (lines.map((l) => l.text).join("").length > 40) {
      return { text: lines.map((l) => l.text).join("\n"), confidence: 99, lines, source: "pdf-text" };
    }
    // Scanned PDF: render the pages and run OCR on them.
    const all = { text: "", lines: [], confs: [], others: [] };
    for (let p = 1; p <= Math.min(doc.numPages, MAX_PAGES); p++) {
      const page = await doc.getPage(p);
      const size = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: READ_SIZE / Math.max(size.width, size.height) });
      const c = document.createElement("canvas");
      c.width = vp.width;
      c.height = vp.height;
      await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      const r = await readPicture(c, onProgress);
      all.text += r.text + "\n";
      all.lines.push(...r.lines);
      all.confs.push(r.confidence);
      all.others.push(...r.others);
    }
    return { text: all.text, lines: all.lines, others: all.others, confidence: Math.round(all.confs.reduce((a, b) => a + b, 0) / (all.confs.length || 1)), source: "pdf-ocr" };
  }
  if (!canvas) canvas = (await prepareImage(file, { maxSize: READ_SIZE })).canvas;
  return { ...(await readPicture(canvas, onProgress)), source: "image-ocr" };
}

function shrink(canvas, maxSize) {
  const scale = Math.min(1, maxSize / Math.max(canvas.width, canvas.height));
  const c = document.createElement("canvas");
  c.width = Math.round(canvas.width * scale);
  c.height = Math.round(canvas.height * scale);
  c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  return c;
}

/**
 * Reads one page. When the item lines don't add up to the total, something was missed or misread, so the
 * page is read again in other ways and the best reading is kept. The rest are returned in `others`, to
 * fill in details such as the invoice number that the best one lacks.
 */
async function readPicture(canvas, onProgress) {
  const clean = evenLight(canvas);
  // Page layout modes of the reader: 6 = one block of text, 4 = one column of lines of different sizes.
  const ways = [() => [clean, "6"], () => [clean, "4"], () => [shrink(clean, 2000), "6"]];
  const reads = [];
  for (const way of ways) {
    const [c, mode] = way();
    const read = await ocrCanvas(c, onProgress, mode);
    const p = parseInvoiceText(read);
    const good = p.items.filter((i) => !i.check).length;
    reads.push({ read, score: (p.reconciled ? 1000 : 0) + good * 10 + (p.items.length - good) * 4 + read.confidence / 100 });
    if (p.reconciled) break;
  }
  reads.sort((a, b) => b.score - a.score);
  return { ...reads[0].read, others: reads.slice(1).map((x) => x.read) };
}

/** Header details missing from the chosen reading, taken from the other readings and marked for checking. */
function fillMissingFields(fields, others, suppliers) {
  for (const o of others) {
    const more = parseInvoiceText(o, suppliers).fields;
    for (const key of ["invoice_no", "invoice_date", "due_date", "po_ref"]) {
      if (!fields[key] && more[key]) fields[key] = { ...more[key], confidence: Math.min(more[key].confidence, 60) };
    }
  }
}

async function ocrCanvas(canvas, onProgress, mode = "6") {
  const worker = await ocrWorker(onProgress);
  ocr.onProgress = onProgress;
  await worker.setParameters({ tessedit_pageseg_mode: mode });
  const { data } = await worker.recognize(canvas);
  const lines = (data.lines || []).map((l) => ({ text: l.text.replace(/\n/g, " ").trim(), confidence: Math.round(l.confidence) })).filter((l) => l.text);
  return { text: data.text, confidence: Math.round(data.confidence), lines: lines.length ? lines : data.text.split("\n").map((t) => ({ text: t, confidence: data.confidence })) };
}

// ---------- field extraction ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, mac: 3, mei: 5, ogo: 8, ogos: 8, okt: 10, dis: 12 };

function toIsoDate(y, m, d) {
  y = Number(y);
  if (y < 100) y += 2000;
  m = Number(m);
  d = Number(d);
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function findDates(s) {
  const out = [];
  let m;
  const numeric = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g; // Malaysia: day first
  while ((m = numeric.exec(s))) out.push({ i: m.index, v: toIsoDate(m[3], m[2], m[1]) });
  const iso = /\b(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/g;
  while ((m = iso.exec(s))) out.push({ i: m.index, v: toIsoDate(m[1], m[2], m[3]) });
  const named = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-]*([A-Za-z]{3,9})[\s\-,]*(\d{2,4})\b/g;
  while ((m = named.exec(s))) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()] || MONTHS[m[2].toLowerCase()];
    if (mon) out.push({ i: m.index, v: toIsoDate(m[3], mon, m[1]) });
  }
  const us = /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/g;
  while ((m = us.exec(s))) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) out.push({ i: m.index, v: toIsoDate(m[3], mon, m[2]) });
  }
  return out.filter((d) => d.v).sort((a, b) => a.i - b.i);
}

const AMOUNT_RE = /(?:RM|MYR)?\s*(-?\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2})|-?\d+\.\d{2})\b/g;
function amountsIn(s) {
  const out = [];
  let m;
  AMOUNT_RE.lastIndex = 0;
  while ((m = AMOUNT_RE.exec(s))) out.push(Number(m[1].replace(/[,\s]/g, "")));
  return out;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const near = (a, b, tol = 0.05) => a > 0 && b > 0 && Math.abs(a - b) <= tol;

const NUM_WORDS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5, SIX: 6, SEVEN: 7, EIGHT: 8, NINE: 9, TEN: 10, ELEVEN: 11, TWELVE: 12, THIRTEEN: 13, FOURTEEN: 14, FIFTEEN: 15, SIXTEEN: 16, SEVENTEEN: 17, EIGHTEEN: 18, NINETEEN: 19, TWENTY: 20, THIRTY: 30, FORTY: 40, FOURTY: 40, FIFTY: 50, SIXTY: 60, SEVENTY: 70, EIGHTY: 80, NINETY: 90 };

/** "RINGGIT MALAYSIA TWO HUNDRED EIGHTEEN AND CENTS FIFTY ONLY" -> 218.5. Null when any word is unclear. */
function amountInWords(text) {
  const m = text.toUpperCase().match(/RINGG\w*\s+(?:MALAYSIA\s*)?:?\s*([A-Z\s\-,&]+?)\s*\bONLY\b/);
  if (!m) return null;
  const value = (part) => {
    let sum = 0, cur = 0, seen = false;
    for (const w of part.split(/[\s\-,&]+/).filter(Boolean)) {
      if (w === "AND") continue;
      if (w === "HUNDRED") cur = (cur || 1) * 100;
      else if (w === "THOUSAND") (sum += (cur || 1) * 1000), (cur = 0);
      else if (NUM_WORDS[w]) cur += NUM_WORDS[w];
      else return null;
      seen = true;
    }
    return seen ? sum + cur : null;
  };
  // Cents come as "AND CENTS FIFTY" or "AND FIFTY CENTS" / "AND SEN FIFTY".
  const rest = m[1].trim();
  const after = rest.match(/^(.*?)\s*(?:AND\s+)?\b(?:CENTS?|SEN)\s+(.+)$/);
  const before = rest.match(/^(.*)\s+AND\s+(.+?)\s+(?:CENTS?|SEN)$/);
  const split = after || before;
  const rm = value(split ? split[1] : rest);
  const cents = split ? value(split[2]) : 0;
  if (rm == null || cents == null || cents > 99) return null;
  return round2(rm + cents / 100);
}

const UNIT_RE = /^(pcs?|kgs?|g|gm|grams?|ctns?|cartons?|pkts?|pit|pk|packs?|packets?|btls?|bottles?|nos?|units?|box(?:es)?|bx|tins?|bags?|trays?|ltrs?|lit(?:er|re)s?|l|ml|sets?|rolls?|cans?|tubs?|jars?|dozen|doz|bundles?|bdl|ea|each|x)\.?$/i;
const SKIP_LINE = /\b(sub)?total\b|\b(tax|sst|gst|discount|rounding|balance|change|cash|tender|jumlah|deposit|cheques?|payment|page|tel|fax|date|tarikh|terms|invoice|receipt|ringgit)\b|amount due/i;

/** The ways one printed number may have been misread: a lost decimal point, or a lost "0." in a quantity. */
function numberReadings(raw, kind) {
  const n = Number(raw.replace(/,/g, ""));
  if (raw.includes(".")) return [n];
  const out = [n];
  if (kind === "qty") {
    if (/^0\d+$/.test(raw)) out.unshift(n / 10 ** (raw.length - 1));
  } else if (raw.length >= 3) out.push(n / 100);
  return out;
}

/** One table row, "1. sweet mango 35.4 kg 8.50 300.90", in any reading where qty x price = total. Null if it isn't a row. */
function readItemRow(l) {
  if (SKIP_LINE.test(l.text)) return null;
  const numbered = /^\W{0,2}\d{1,3}\s*[.),]\s*\D/.test(l.text);
  const t = l.text.replace(/^\W{0,2}\d{1,3}\s*[.)]\s*/, "").replace(/\b(?:RM|MYR)\s*(?=\d)/gi, "").replace(/(\d)\s*(kg|gm|g|pcs|pkt|ctn|btl|ml|l)\b/gi, "$1 $2");
  const toks = t.split(/\s+/).filter(Boolean);
  const nums = [];
  toks.forEach((tok, i) => {
    const m = tok.match(/^[@|]?(\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?|\d+(?:\.\d{1,4})?)[\]|)}.,]?$/);
    if (m) nums.push({ i, raw: m[1] });
  });
  const desc = (end) => toks.slice(0, end).join(" ").replace(/[\s|_=~\-—:;.,]+$/, "").replace(/^[\s|_=~\-—:;.,]+/, "");
  const unitNear = (q) => {
    if (UNIT_RE.test(toks[q.i + 1] || "")) return { unit: toks[q.i + 1], end: q.i };
    if (q.i > 1 && UNIT_RE.test(toks[q.i - 1] || "")) return { unit: toks[q.i - 1], end: q.i - 1 };
    return { unit: "", end: q.i };
  };
  const build = (q, qty, price, total, check) => {
    const u = unitNear(q);
    const d = desc(u.end);
    if (!/[a-z]{2,}/i.test(d) && !/[^\x00-\x7f]{2,}/.test(d)) return null;
    if (!(qty > 0 && qty < 100000)) return null;
    const unit = /^(x|pit)\.?$/i.test(u.unit) ? (/^x/i.test(u.unit) ? "" : "pkt") : u.unit.replace(/\.$/, "").toLowerCase();
    return { description: d.slice(0, 200), qty, unit, unit_price: price, line_total: round2(total), confidence: l.confidence, check };
  };

  // 1. Three numbers that multiply out. Prefer readings that change nothing, then the right-most ones.
  let best = null;
  for (let c = nums.length - 1; c >= 2; c--)
    for (let b = c - 1; b >= 1; b--)
      for (let a = b - 1; a >= 0; a--) {
        if (nums[c].i - nums[b].i > 3 || nums[b].i - nums[a].i > 3) continue;
        numberReadings(nums[a].raw, "qty").forEach((qty) =>
          numberReadings(nums[b].raw, "money").forEach((price) =>
            numberReadings(nums[c].raw, "money").forEach((total) => {
              if (!(qty > 0 && price > 0 && total > 0) || Math.abs(qty * price - total) > 0.011 + total * 0.0005) return;
              const changed = [[nums[a], qty], [nums[b], price], [nums[c], total]].filter(([n, v]) => Number(n.raw.replace(/,/g, "")) !== v).length;
              const whole = [nums[b], nums[c]].filter((n) => !n.raw.includes(".")).length - changed;
              const score = changed * 2 + Math.max(0, whole) * 3 + (nums[c].i - nums[a].i) * 0.1;
              if (!best || score < best.score) best = { score, item: build(nums[a], qty, price, total, false) };
            })));
      }
  if (best?.item) return best.item;

  // 2. Quantity and price with the total missing, or not matching: keep the row, marked for checking.
  const money = nums.filter((n) => /\.\d{2,4}$/.test(n.raw));
  const val = (n) => Number(n.raw.replace(/,/g, ""));
  for (const q of nums) {
    const hasUnit = !!unitNear(q).unit;
    const next = nums.filter((n) => n.i > q.i);
    if (!next.length) continue;
    const price = money.find((n) => n.i > q.i);
    if (!price || price.i - q.i > 3 || !(hasUnit || numbered || money.length >= 2)) continue;
    const total = money.find((n) => n.i > price.i);
    // A lost "0." only matters here when the total can't confirm it.
    const qty = numberReadings(q.raw, "qty")[0];
    if (!total && !hasUnit) continue;
    const item = build(q, qty, val(price), total ? val(total) : qty * val(price), true);
    if (item) return item;
  }

  // 3. Only a quantity with its unit survived on a numbered row: still show it so nothing goes missing.
  if (numbered) {
    const q = nums.find((n) => UNIT_RE.test(toks[n.i + 1] || ""));
    if (q) return build(q, numberReadings(q.raw, "qty")[0], 0, 0, true);
  }
  return null;
}

/**
 * The reader only knows English, so Chinese or Thai names come out as scraps like "#47" or "BH".
 * They are cut from the end of the name (or before a bracket) so names match the stock list.
 */
function tidyName(name) {
  const scrap = (w) => (/^[A-Za-z]{1,2}$/.test(w) && !/^(s|m|l|xl|a|b|c)$/i.test(w)) || /^#/.test(w) || /[^\w'’().,&/%+\-"]/.test(w) || /^\W+$/.test(w) || /^[a-z]{1,2}&$/i.test(w);
  const cut = (part) => {
    const w = part.trim().split(/\s+/);
    while (w.length > 1 && (scrap(w[w.length - 1]) || (/^\d$/.test(w[w.length - 1]) && scrap(w[w.length - 2])))) w.pop();
    return w.join(" ");
  };
  const m = name.match(/^([^(]+)(\(.*\))$/);
  const out = m ? `${cut(m[1])} ${m[2]}` : cut(name);
  return /[a-z]{2,}/i.test(out) ? out : name;
}

function readItems(lines) {
  const items = [];
  // The table ends at the total. Below it are notes and bank details, which are numbered too.
  const isEnd = (t) => /^\W*(notes?|terms and conditions)\b\s*:?|ringg\w*\s+malaysia|all cheques|goods sold/i.test(t);
  let ended = false;
  lines.forEach((l, i) => {
    // The next page starts with its own header, so reading resumes there.
    if (/\bdescription\b|\bqty\b|\bquantity\b/i.test(l.text)) ended = false;
    if (isEnd(l.text)) ended = true;
    if (ended) return;
    let item = readItemRow(l);
    // Long names wrap: numbers alone on a line belong to the text line above.
    if (!item && i > 0 && /^\W*\d/.test(l.text) && !/[a-z]{4,}/i.test(l.text) && /[a-z]{3,}/i.test(lines[i - 1].text) && !/\d+\.\d{2}\b/.test(lines[i - 1].text)) {
      if (!SKIP_LINE.test(lines[i - 1].text) && !/\b(description|qty|quantity|price)\b/i.test(lines[i - 1].text)) {
        item = readItemRow({ text: `${lines[i - 1].text} ${l.text}`, confidence: Math.min(l.confidence, lines[i - 1].confidence) });
      }
    }
    if (!item) return;
    // "3 lemon": the row number, with its dot lost.
    const row = item.description.match(/^(\d{1,2})\s+(?=[a-z])/i);
    if (row && Number(row[1]) === items.length + 1) item.description = item.description.slice(row[0].length);
    if (item.confidence < 99) item.description = tidyName(item.description);
    items.push(item);
  });
  return items;
}

function parseInvoiceText(result, suppliers = []) {
  const lines = (result.lines || []).filter((l) => l.text.trim()).map((l) => ({ ...l, text: l.text.replace(/\s+/g, " ") }));
  const text = lines.map((l) => l.text).join("\n");
  const lower = text.toLowerCase();
  const fields = {};
  const set = (key, value, conf, line) => {
    if (value == null || value === "" || fields[key]) return;
    fields[key] = { value, confidence: Math.round(conf ?? result.confidence ?? 0), line: line?.slice(0, 120) };
  };

  // Supplier: a known supplier name in the text, else a company-looking line near the top.
  // Spacing and punctuation differ between a scan and the supplier list, so both are ignored.
  const plain = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, "");
  const known = suppliers.filter((s) => s.name && plain(lower).includes(plain(s.name))).sort((a, b) => b.name.length - a.name.length)[0];
  if (known) {
    set("supplier_id", known.id, 95);
    set("supplier_name", known.name, 95);
  } else {
    const company = lines.slice(0, 12).find((l) => /\b(sdn\.?\s*bhd|bhd|enterprise|trading|plt|resources|marketing|supplies|food|industries|co\.)\b/i.test(l.text));
    const first = company || lines.slice(0, 5).find((l) => /[a-z]{3,}/i.test(l.text) && !/invoice|receipt|bill|tax/i.test(l.text));
    if (first) set("supplier_name", first.text.replace(/(\b(?:sdn\.?\s*bhd|enterprise|plt)\b\.?).*$/i, "$1").replace(/\s*\(.*?\)\s*/g, " ").replace(/[^\w&.,'\- ]/g, "").trim().slice(0, 100), company ? first.confidence : Math.min(first.confidence, 55), first.text);
  }

  for (const l of lines) {
    const t = l.text;
    const tl = t.toLowerCase();
    // Invoice number
    const inv = /\b(reg|company|account|acc|tel|fax|phone)\b/i.test(t) && !/\binv/i.test(t) ? null : t.match(/(?:invoice|inv|bill|receipt|resit|doc(?:ument)?|ref)\s*(?:no\.?|number|num|#)\s*[:.#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,24})/i)
      || t.match(/\b(?:no\.?|#)\s*[:.]?\s*([A-Z]{0,4}[\-\/]?\d{3,}[A-Z0-9\-\/]*)/i);
    if (inv && !/date|tarikh/i.test(inv[1])) {
      // A capital I before the dash is often read as 1, l or I1: "I-164051" becomes "1-164051".
      const fixed = inv[1].replace(/^(?:[1l]|I1)-(?=\d{5,}$)/, "I-");
      set("invoice_no", fixed, fixed === inv[1] ? l.confidence : Math.min(l.confidence, 60), t);
    }
    // PO reference
    const po = t.match(/\b(?:p\.?o\.?|purchase order)\s*(?:no\.?|#)?\s*[:.]?\s*([A-Z0-9][A-Z0-9\-\/]{2,})/i);
    if (po) set("po_ref", po[1], l.confidence, t);
    // Tax identifiers
    const tax = t.match(/\b(?:sst|gst|tin|tax)\s*(?:reg(?:istration)?\.?)?\s*(?:no\.?|id)?\s*[:.]?\s*([A-Z0-9][A-Z0-9\-]{5,})/i);
    if (tax) set("tax_no", tax[1], l.confidence, t);
    // Dates
    const dates = findDates(t);
    if (dates.length) {
      if (/due|tarikh akhir|payment by/.test(tl)) set("due_date", dates[0].v, l.confidence, t);
      else if (/date|tarikh|dated/.test(tl)) set("invoice_date", dates[0].v, l.confidence, t);
    }
    // Payment terms
    const terms = t.match(/(?:terms?|credit)\s*[:.]?\s*(\d{1,3})\s*days?/i) || t.match(/\bnet\s*(\d{1,3})\b/i);
    if (terms) set("terms_days", Number(terms[1]), l.confidence, t);
  }
  if (!fields.invoice_date) {
    const all = findDates(text);
    if (all.length) set("invoice_date", all[0].v, Math.min(result.confidence ?? 60, 60));
  }

  // Money: look for labelled totals, last amount on the line wins.
  const labelled = (re, not) => {
    const hits = lines.filter((l) => re.test(l.text.toLowerCase()) && !not?.test(l.text.toLowerCase()) && amountsIn(l.text).length);
    if (!hits.length) return null;
    const l = hits[hits.length - 1];
    const a = amountsIn(l.text);
    return { value: Math.abs(a[a.length - 1]), conf: l.confidence, line: l.text };
  };
  const subRe = /sub[\s-]*total|jumlah\s*kecil/;
  const totalLine =
    labelled(/grand\s*total|total\s*(amount\s*)?(due|payable)|amount\s*(due|payable)|jumlah\s*(besar|keseluruhan)|net\s*total|total\s*\(?rm|nett/) ||
    labelled(/\btotal\b|jumlah/, subRe);
  const subtotal = labelled(subRe);
  const taxAmt = labelled(/\b(sst|gst|service\s*tax|sales\s*tax|tax|cukai)\b(?!.*(no|reg|id)\b)/);
  const disc = labelled(/discount|diskaun|less/);
  const round = labelled(/rounding|pembundaran/);

  const items = readItems(lines);
  const itemSum = round2(items.reduce((s, it) => s + it.line_total, 0));

  // Total: the figure, the amount written in words and the sum of the lines check each other.
  const words = amountInWords(text);
  const noDot = lines.filter((l) => /\btot?a?l\b|jumlah|ringg/i.test(l.text)).flatMap((l) => l.text.match(/\b\d{3,7}\b/g) || []).map((n) => Number(n) / 100);
  let total = totalLine;
  if (words && words !== total?.value) total = { value: words, conf: near(words, itemSum) || noDot.some((n) => near(n, words)) ? 90 : 65, line: "Amount in words" };
  else if (!total && itemSum && noDot.some((n) => near(n, itemSum))) total = { value: itemSum, conf: 85, line: "Total, matches the lines" };
  else if (total && (words || near(itemSum, total.value))) total.conf = Math.max(total.conf, 90);
  if (total) set("total", total.value, total.conf, total.line);
  else {
    const all = amountsIn(text);
    if (all.length) set("total", Math.max(itemSum, ...all.map(Math.abs)), Math.min(result.confidence ?? 50, 45));
  }
  if (subtotal && (!total || subtotal.value <= total.value)) set("subtotal", subtotal.value, subtotal.conf, subtotal.line);
  if (taxAmt && (!total || taxAmt.value < total.value)) set("tax", taxAmt.value, taxAmt.conf, taxAmt.line);
  if (disc && (!total || disc.value < total.value)) set("discount", disc.value, disc.conf, disc.line);
  if (round) set("rounding", round.value, round.conf, round.line);

  // When the lines add up to the total, the line totals are right, so a quantity that doesn't fit was misread.
  const target = [subtotal?.value, total?.value].filter(Boolean);
  const reconciled = items.length > 0 && target.some((t) => near(t, itemSum));
  for (const it of items) {
    if (reconciled && it.check && it.unit_price > 0) {
      const qty = Math.round((it.line_total / it.unit_price) * 1000) / 1000;
      if (Math.abs(qty * it.unit_price - it.line_total) <= 0.011) it.qty = qty;
    }
    if (it.check) it.confidence = Math.min(it.confidence, 60);
  }
  return { fields, items, reconciled, text, confidence: result.confidence, source: result.source };
}
