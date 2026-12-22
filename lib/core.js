// Shared helpers: errors, input parsing, roles/permissions and the audit log.
const { pool } = require("../db");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const textOrNull = (v) => text(v) || null;

function parseNumber(value, field, { required = false, allowNegative = false, decimals = 2 } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${field} is required`);
    return undefined;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  if (!allowNegative && n < 0) throw new HttpError(400, `${field} cannot be negative`);
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function parseDate(value, field = "date") {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, `${field} must be a date in YYYY-MM-DD format`);
  }
  return value;
}

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;

// ---------- roles & permissions ----------

const ROLES = {
  admin: "Owner / Admin",
  manager: "Outlet manager",
  storekeeper: "Storekeeper",
  finance: "Finance",
  hr: "HR / Payroll",
  cashier: "Cashier",
  kitchen: "Kitchen / Barista",
  staff: "Staff",
};

const PERMISSIONS = {
  "stock.move": ["admin", "manager", "storekeeper", "finance", "hr", "cashier", "kitchen", "staff"],
  "items.edit": ["admin", "manager", "storekeeper"],
  "items.delete": ["admin", "manager"],
  "costs.view": ["admin", "manager", "storekeeper", "finance"],
  "counts.enter": ["admin", "manager", "storekeeper"],
  "counts.approve": ["admin", "manager"],
  "suppliers.view": ["admin", "manager", "storekeeper", "finance"],
  "suppliers.edit": ["admin", "manager", "storekeeper", "finance"],
  "suppliers.bank": ["admin", "finance"],
  "invoices.view": ["admin", "manager", "storekeeper", "finance"],
  "invoices.edit": ["admin", "manager", "storekeeper", "finance"],
  "invoices.approve": ["admin", "manager", "finance"],
  "payments.edit": ["admin", "finance"],
  "purchasing.view": ["admin", "manager", "storekeeper", "finance"],
  "purchasing.edit": ["admin", "manager", "storekeeper"],
  "purchasing.approve": ["admin", "manager"],
  "receiving.edit": ["admin", "manager", "storekeeper"],
  "receiving.approve": ["admin", "manager"],
  "menu.view": ["admin", "manager", "kitchen", "cashier", "finance", "storekeeper"],
  "menu.edit": ["admin", "manager"],
  "prep.produce": ["admin", "manager", "kitchen", "storekeeper"],
  "hr.view": ["admin", "manager", "hr", "finance"],
  "hr.edit": ["admin", "hr"],
  "hr.pay": ["admin", "hr", "finance"],
  "hr.files": ["admin", "hr"],
  "roster.edit": ["admin", "manager", "hr"],
  "attendance.approve": ["admin", "manager", "hr"],
  "attendance.kiosk": ["admin", "manager", "hr", "cashier"],
  "leave.approve": ["admin", "manager", "hr"],
  "payroll.view": ["admin", "hr", "finance"],
  "payroll.edit": ["admin", "hr"],
  "payroll.approve": ["admin", "manager"],
  "payroll.lock": ["admin", "finance"],
  "statutory.edit": ["admin"],
  "ops.log": ["admin", "manager", "storekeeper", "finance", "hr", "cashier", "kitchen", "staff"],
  "ops.manage": ["admin", "manager"],
  "training.edit": ["admin", "manager", "hr"],
  "loyalty.use": ["admin", "manager", "cashier"],
  "loyalty.manage": ["admin", "manager"],
  "eotm.view": ["admin", "manager", "hr"],
  "eotm.score": ["admin", "manager", "hr"],
  "eotm.approve": ["admin"],
  "cash.view": ["admin", "manager", "finance"],
  "cash.record": ["admin", "manager", "finance"],
  "cash.verify": ["admin", "finance"],
  "cash.accounts": ["admin", "finance"],
  "supply.view": ["admin", "manager", "storekeeper", "finance"],
  "supply.edit": ["admin", "manager", "storekeeper"],
  "supply.prices": ["admin", "manager", "finance"],
  "supply.pay": ["admin", "manager", "finance"],
  "reports.view": ["admin", "manager", "finance"],
  "dashboard.view": ["admin", "manager", "finance"],
  "audit.view": ["admin"],
  "users.manage": ["admin"],
  "settings.edit": ["admin"],
  "backup.import": ["admin"],
};

const can = (role, perm) => (PERMISSIONS[perm] || []).includes(role);
const permissionsFor = (role) => Object.keys(PERMISSIONS).filter((p) => can(role, p));

function requirePerm(perm) {
  return (req, res, next) => {
    if (!can(req.user?.role, perm)) return next(new HttpError(403, "You don't have access to this"));
    next();
  };
}

// ---------- audit ----------

function audit(db, user, action, entity, entityId, details) {
  return (db || pool).query(
    "INSERT INTO audit_log (user_id, username, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5, $6)",
    [user?.sub ?? null, user?.username ?? null, action, entity ?? null, entityId == null ? null : String(entityId), details ? JSON.stringify(details) : null]
  );
}

// ---------- settings ----------

async function getSettings(db = pool) {
  const { rows } = await db.query("SELECT key, value FROM settings");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// Logged-in users, remembered for a short while so each click doesn't need an extra database trip.
// Role changes, switch-offs and deletes clear the entry, so they still apply straight away.
const USER_CACHE_MS = 60 * 1000;
const userCache = new Map();
async function loadUser(id) {
  const hit = userCache.get(id);
  if (hit && hit.until > Date.now()) return hit.user;
  const { rows } = await pool.query("SELECT id, username, role, active, full_name, session_version FROM users WHERE id = $1", [id]);
  const user = rows[0] || null;
  userCache.set(id, { user, until: Date.now() + USER_CACHE_MS });
  return user;
}
const forgetUser = (id) => userCache.delete(Number(id));

const idParam = (v) => {
  if (!/^\d+$/.test(String(v))) throw new HttpError(404, "Not found");
  return Number(v);
};

module.exports = {
  HttpError, text, textOrNull, parseNumber, parseDate, round2, round4,
  ROLES, PERMISSIONS, can, permissionsFor, requirePerm, audit, getSettings, idParam, loadUser, forgetUser,
};
