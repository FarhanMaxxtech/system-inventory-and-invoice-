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
  manager: "Manager",
  supervisor: "Supervisor",
  staff: "Staff",
};

// The owner's rules (2026-12-23): the manager gets everything except finance and payments, the supervisor
// gets stock, invoice uploads, checklists and cash flow, and staff only see the schedule and their own leave.
// Everyone with a login can see their own shifts, ask for leave and see their leave balance (/me).
const OWNER = ["admin"];
const MANAGERS = ["admin", "manager"];
const SUPERVISORS = ["admin", "manager", "supervisor"];
const EVERYONE = ["admin", "manager", "supervisor", "staff"];

const PERMISSIONS = {
  // stock
  "stock.view": SUPERVISORS,
  "stock.move": SUPERVISORS,
  "items.edit": SUPERVISORS,
  "items.delete": MANAGERS,
  "costs.view": MANAGERS,
  "counts.enter": SUPERVISORS,
  "counts.approve": MANAGERS,
  "backup.import": MANAGERS,
  "menu.view": MANAGERS,
  "menu.edit": MANAGERS,
  "prep.produce": MANAGERS,
  // buying
  "suppliers.view": MANAGERS,
  "suppliers.add": SUPERVISORS, // a new supplier while uploading its first invoice
  "suppliers.edit": MANAGERS,
  "suppliers.bank": OWNER,
  "invoices.view": SUPERVISORS,
  "invoices.edit": SUPERVISORS,
  "invoices.approve": MANAGERS,
  "purchasing.view": MANAGERS,
  "purchasing.edit": MANAGERS,
  "purchasing.approve": MANAGERS,
  "receiving.edit": MANAGERS,
  "receiving.approve": MANAGERS,
  // team
  "roster.view": EVERYONE,
  "roster.edit": MANAGERS,
  "hr.view": MANAGERS,
  "hr.edit": MANAGERS,
  "hr.files": MANAGERS,
  "attendance.approve": MANAGERS,
  "attendance.kiosk": MANAGERS,
  "leave.approve": MANAGERS,
  "training.edit": MANAGERS,
  "ops.log": SUPERVISORS,
  "ops.manage": MANAGERS,
  "eotm.view": MANAGERS,
  "eotm.score": MANAGERS,
  "eotm.approve": MANAGERS,
  "me.more": MANAGERS, // own attendance and Employee of the Month on My work
  // customers and cup supply
  "loyalty.use": MANAGERS,
  "loyalty.manage": MANAGERS,
  "supply.view": MANAGERS,
  "supply.edit": MANAGERS,
  "supply.prices": MANAGERS,
  "supply.pay": OWNER, // what shops owe and their payments
  // cash flow: the owner gave this to supervisors
  "cash.view": ["admin", "supervisor"],
  "cash.record": ["admin", "supervisor"],
  "cash.verify": OWNER,
  "cash.accounts": OWNER,
  // finance and payments
  "payments.view": OWNER,
  "payments.edit": OWNER,
  "reports.finance": OWNER,
  "hr.pay": OWNER,
  "me.payslips": OWNER,
  "payroll.view": OWNER,
  "payroll.edit": OWNER,
  "payroll.approve": OWNER,
  "payroll.lock": OWNER,
  "statutory.edit": OWNER,
  "settings.finance": OWNER,
  // running the system
  "reports.view": MANAGERS,
  "dashboard.view": MANAGERS,
  "settings.edit": MANAGERS,
  "users.manage": MANAGERS, // a manager only reaches supervisor and staff logins, see mayManageRole
  "audit.view": OWNER, // lists pay changes and payments
};

const can = (role, perm) => (PERMISSIONS[perm] || []).includes(role);
const permissionsFor = (role) => Object.keys(PERMISSIONS).filter((p) => can(role, p));

// Only the owner may touch owner and manager logins, so a manager can't give anyone (or themselves) more access.
const mayManageRole = (role, target) => role === "admin" || (can(role, "users.manage") && ["supervisor", "staff"].includes(target));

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
  ROLES, PERMISSIONS, can, mayManageRole, permissionsFor, requirePerm, audit, getSettings, idParam, loadUser, forgetUser,
};
