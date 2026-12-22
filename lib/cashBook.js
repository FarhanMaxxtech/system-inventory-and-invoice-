// Shared by the cash book and cup supply: account checks and the plain monthly Excel report.
const { HttpError, getSettings } = require("./core");

const todayMY = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

async function getAccount(db, id) {
  const { rows } = await db.query("SELECT * FROM cash_accounts WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(400, "Choose an account");
  return rows[0];
}

function checkDate(acc, date) {
  if (date < acc.opening_date) throw new HttpError(400, `${acc.name} starts on ${acc.opening_date}. Enter a date on or after it, or change the start date in Accounts.`);
  if (date > todayMY()) throw new HttpError(400, "The date can't be in the future");
}

// ---------- monthly reports (Excel) ----------

function monthOf(q) {
  const m = /^\d{4}-\d{2}$/.test(String(q.month || "")) ? String(q.month) : todayMY().slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  return { month: m, from: `${m}-01`, to: last };
}

// A plain one-sheet workbook with the company title, a green header row and set column widths.
async function simpleReport(res, { title, period, file, columns, rows, total }) {
  const ExcelJS = require("exceljs");
  const s = await getSettings();
  const green = "FF29683A";
  const thin = { style: "thin", color: { argb: "FFD9D9DE" } };
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(title.slice(0, 31), { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
  ws.columns = columns.map((c) => ({ width: c.width }));
  const n = columns.length;
  ws.mergeCells(1, 1, 1, n);
  ws.getCell(1, 1).value = `${s.company_name || "Cheevit Cheeva"} · ${title}`;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: green } };
  ws.getRow(1).height = 22;
  ws.mergeCells(2, 1, 2, n);
  ws.getCell(2, 1).value = `${period}${s.legal_name ? "  ·  " + s.legal_name : ""}`;
  ws.getCell(2, 1).font = { size: 10, color: { argb: "FF71717A" } };
  const head = ws.getRow(4);
  head.values = columns.map((c) => c.label);
  head.height = 30;
  head.eachCell((c) => {
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: green } };
    c.alignment = { vertical: "middle", horizontal: columns[c.col - 1].align || "left", wrapText: true };
  });
  const MONEY = '#,##0.00;[Red]-#,##0.00;"-"';
  const fmt = (row) =>
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      if (c.money) cell.numFmt = MONEY;
      if (c.date) cell.numFmt = "d mmm yyyy (ddd)";
      cell.alignment = { horizontal: c.align || "left", vertical: "middle" };
      cell.border = { bottom: thin };
    });
  for (const r of rows) {
    const row = ws.addRow(r.values);
    fmt(row);
    if (r.style) r.style(row);
  }
  if (total) {
    const t = ws.addRow(total);
    fmt(t);
    t.height = 22;
    t.eachCell({ includeEmpty: true }, (c) => {
      c.font = { bold: true, size: 12, color: { argb: green } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7F1EA" } };
      c.border = { top: { style: "thin", color: { argb: green } }, bottom: { style: "thin", color: { argb: green } } };
    });
  }
  ws.pageSetup = { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("Content-Disposition", `attachment; filename="${file}"`);
  await wb.xlsx.write(res);
  res.end();
}
const monthName = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const utcDate = (d) => new Date(`${d}T00:00:00Z`);

module.exports = { todayMY, getAccount, checkDate, monthOf, simpleReport, monthName, utcDate };
