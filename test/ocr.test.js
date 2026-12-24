// Tests for reading invoice fields out of scanned text. The texts below follow the layout and the typical
// misreadings of real scans: junk after the last column, lost decimal points, "nos" as the unit.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../public/js/ocr.js"), "utf8"), ctx);
const read = (text, suppliers = [], confidence = 65) =>
  JSON.parse(JSON.stringify(ctx.parseInvoiceText({ lines: text.trim().split("\n").map((t) => ({ text: t, confidence })), confidence }, suppliers)));
const rows = (r) => r.items.map((i) => [i.qty, i.unit, i.unit_price, i.line_total]);

const SEVEN = [[35.4, "kg", 8.5, 300.9], [5, "kg", 8.5, 42.5], [5, "nos", 1.8, 9], [0.5, "kg", 6.5, 3.25], [0.2, "kg", 14.5, 2.9], [1, "", 6.5, 6.5], [3, "pkt", 11.5, 34.5]];

test("photo with junk at the row ends: all seven items, total agrees", () => {
  const r = read(`FRUIT SUPPLIER SDN BHD (1050187.m)
Date 1 19/12/2026
TEL : : Page Dolo
RM RM
1. sweet mango 35.4 kg 8.50 300.90
2. lime BH 5 kg 8.50 42.50 »
3. lemon F# (100 NOS/CTN) 5 nos 1.80 so [EEE
4. pandan leaf Fn 05 kg 6.50 3 BE
=
5. mint leaf 02 kg 14.50 290 Bo
6. rosemary 1 0.1 6.50 650 Tes
[eo
7a bebe) 3 pkt 11.50 34.50 ee
RINGGIT MALAYSIA THREE HUNDRED NINETY NINE AND CENTS FIFTY FIVE ONLY Total 399.55]
2, Goods sold her retur refundable. Otherwise
3. Payment can B 19555336,`);
  assert.deepEqual(rows(r), SEVEN);
  assert.deepEqual(r.items.slice(0, 5).map((i) => i.description), ["sweet mango", "lime", "lemon (100 NOS/CTN)", "pandan leaf", "mint leaf"]);
  assert.equal(r.reconciled, true);
  assert.equal(r.fields.total.value, 399.55);
  assert.equal(r.fields.supplier_name.value, "FRUIT SUPPLIER SDN BHD");
  assert.equal(r.fields.invoice_date.value, "2026-12-19");
});

test("photo with lost decimal points and a misread quantity", () => {
  const r = read(`FRUIT SUPPLIER SDN BHD (ons
0 INVOICE No. : 1-164051
Item Description RET Qty UOM U/ Price Disc. Total
1. sweet mango 35.4 kg 8.50 300.90
2. lime MH 5 kg 850 42.50
3. lemon fi (100 NOS/CTN) 5 nos 1.80 9.00
4. pandan leaf FM 05 kg 6.50 3.25
5. mint leaf 02 kg 14.50 2.90
6. rosemary 1 0.1 6.50 6.50
7. blue berry 9 pit 11.50 34.50
Sal a. 4909099
aa RINGGLT MALAYSIA THREE HUNDRED NINETY NINE AND CENTS FIFTY FIVE ONLY Total 39955)
1. All cheques should be crossed`);
  assert.deepEqual(rows(r), SEVEN);
  assert.equal(r.fields.total.value, 399.55);
  assert.equal(r.fields.invoice_no.value, "I-164051");
  assert.equal(r.items[6].confidence <= 60, true); // corrected quantity is still marked for checking
});

test("PDF text with double spaces, matched to a known supplier", () => {
  const r = read(`FRUIT  SUPPLIER  SDN  BHD  (1099187  -  T)
INVOICE  No.  :  I-104815
Item  Description  Qty  UOM  U/ Price  Disc.  Total
1.  sweet mango  42  kg  7.50  315.00
2.  pandan leaf  10  kg  6.50  65.00
3.  lemon  (100 NOS/CTN)  15  nos  1.20  18.00
4.  lime  20  kg  7.50  150.00
RINGGIT MALAYSIA FIVE HUNDRED FORTY EIGHT ONLY  Total
548.00`, [{ id: 7, name: "Fruit Supplier Sdn. Bhd." }], 99);
  assert.equal(r.items.length, 4);
  assert.deepEqual(rows(r)[2], [15, "nos", 1.2, 18]);
  assert.equal(r.fields.total.value, 548);
  assert.equal(r.fields.supplier_id.value, 7);
  assert.equal(r.fields.invoice_no.value, "I-104815");
});

test("company registration number is not the invoice number; unit before quantity", () => {
  const r = read(`INVOICE Shalit
Ice Cream Enterprise 84-1-1, LORONG SELANGOR, Jo ERE
Company Reg. No. AB1007102-X GAYA
Invoice no.: 260554
Invoice date: 04/12/2026
# Product or service Qty Rate Amount
1. Coconut Ice Cream - Original Flavour liter 12 RM 115.00 RM 1,380.00
Total RM 1,380.00
Note to customer
1. stored at 18 kg 5.00 90.00`);
  assert.equal(r.fields.invoice_no.value, "260554");
  assert.equal(r.fields.supplier_name.value, "Ice Cream Enterprise");
  assert.deepEqual(rows(r), [[12, "liter", 115, 1380]]);
  assert.equal(r.fields.total.value, 1380);
});

test("total read only as words, subtotal and tax, wrapped names", () => {
  const r = read(`Description Qty Price Amount
Whole milk full cream
12 btl 7.90 94.80
Coffee beans 2 kg 60.00 120.00
Subtotal 214.80
SST 6% 12.89
Total 227.69`);
  assert.deepEqual(rows(r), [[12, "btl", 7.9, 94.8], [2, "kg", 60, 120]]);
  assert.equal(r.fields.total.value, 227.69);
  assert.equal(r.fields.subtotal.value, 214.8);
  assert.equal(read("1. sweet mango 23 kg 9.50 218.50\nRINGGIT MALAYSIA TWO HUNDRED EIGHTEEN AND CENTS FIFTY ONLY Tol 21850").fields.total.value, 218.5);
  assert.equal(ctx.amountInWords("RINGGIT MALAYSIA ONE THOUSAND TWO HUNDRED AND FIFTY SEN ONLY"), 1200.5);
});
