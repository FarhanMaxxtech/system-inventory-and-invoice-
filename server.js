require("dotenv").config({ quiet: true });

const path = require("path");
const express = require("express");
const compression = require("compression");
const crypto = require("crypto");
const fs = require("fs");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool, migrate } = require("./db");
const { HttpError, text, ROLES, permissionsFor, getSettings, loadUser, forgetUser } = require("./lib/core");
const { securityHeaders, loginLimiter } = require("./lib/security");
const { setupKeepAwake } = require("./lib/keepAwake");

const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL = process.env.TOKEN_TTL || "12h";

if (!JWT_SECRET || JWT_SECRET.length < 16) {
  console.error("JWT_SECRET must be set in .env (at least 16 characters).");
  process.exit(1);
}

const app = express();
// Don't tell visitors which server software runs the app.
app.disable("x-powered-by");
// Render puts one proxy in front of the app: trust it for the visitor's address and for HTTPS.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));
// The page and the API come from the same address, so no other website is allowed to call the API
// (no CORS headers are sent), and browsers get safety headers on every response.
app.use(securityHeaders);
// Send pages and data zipped: about a fifth of the size, so they arrive faster on phones and slow Wi-Fi.
app.use(compression());
const RAW_UPLOADS = ["/api/documents", "/api/hr-files", "/api/ops-files", "/api/cash-files"];
app.use((req, res, next) => (RAW_UPLOADS.includes(req.path) && req.method === "POST" ? next() : express.json({ limit: "5mb" })(req, res, next)));

// The browser keeps the app's scripts, styles and logo instead of asking the server for each one on every visit.
// index.html links them with a fingerprint of their contents (?v=...), so a new deploy is picked up at once.
const PUBLIC_DIR = path.join(__dirname, "public");
const assetVersion = crypto
  .createHash("sha1")
  .update(
    ["styles.css", "logo.png", ...fs.readdirSync(path.join(PUBLIC_DIR, "js")).sort().map((f) => `js/${f}`)]
      .map((f) => fs.readFileSync(path.join(PUBLIC_DIR, f)))
      .reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0))
  )
  .digest("hex")
  .slice(0, 10);
const indexHtml = fs
  .readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8")
  .replace(/(src|href)="((?:js\/[\w-]+\.js)|styles\.css|logo\.png)"/g, `$1="$2?v=${assetVersion}"`);
const sendIndex = (req, res) => res.set("Cache-Control", "no-cache").type("html").send(indexHtml);
app.get(["/", "/index.html"], sendIndex);
app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders: (res) => res.set("Cache-Control", "public, max-age=31536000, immutable"),
  })
);

// OCR and PDF libraries are served from this app, so invoice scanning needs no outside CDN.
const vendor = (route, dir) => app.use(route, express.static(path.join(__dirname, "node_modules", dir), { maxAge: "7d", fallthrough: false }));
vendor("/vendor/tesseract", "tesseract.js/dist");
vendor("/vendor/tesseract-core", "tesseract.js-core");
vendor("/vendor/lang", "@tesseract.js-data/eng/4.0.0_best_int");
vendor("/vendor/pdfjs", "pdfjs-dist/build");
vendor("/vendor/xlsx", "read-excel-file/bundle");
vendor("/vendor/jspdf", "jspdf/dist");

// ---------- auth ----------

function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username, role: user.role, v: user.session_version || 0 }, JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: TOKEN_TTL,
  });
}

// Used when the username doesn't exist, so a wrong username takes as long as a wrong password
// and nobody can find out which usernames exist by timing the answer.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);
const MIN_PASSWORD = 8;

const publicUser = (u) => ({
  id: u.id ?? u.sub,
  username: u.username,
  full_name: u.full_name ?? null,
  role: u.role,
  role_label: ROLES[u.role] || u.role,
  permissions: permissionsFor(u.role),
});

async function requireAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, "Please log in"));
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return next(new HttpError(401, "Session expired, please log in again"));
  }
  // Re-read the role so that role changes and deactivation apply straight away.
  try {
    const u = await loadUser(payload.sub);
    if (!u || !u.active) return next(new HttpError(401, "This account is no longer active"));
    // A password change or reset signs out every older login.
    if ((payload.v || 0) !== (u.session_version || 0)) return next(new HttpError(401, "Your password was changed, please log in again"));
    req.user = { sub: u.id, username: u.username, role: u.role, full_name: u.full_name };
    next();
  } catch (err) {
    next(err);
  }
}

app.get("/api/health", async (req, res) => {
  let database = "ok";
  try {
    await pool.query("SELECT 1");
  } catch {
    database = "unreachable";
  }
  res.status(database === "ok" ? 200 : 503).json({
    status: database === "ok" ? "ok" : "degraded",
    database,
    message: "Cafe management system is running",
  });
});

app.get("/api/public-info", async (req, res) => {
  let s = {};
  try {
    s = await getSettings();
  } catch {}
  res.json({ company_name: s.company_name || "Cheevit Cheeva", legal_name: s.legal_name ?? "Forsee Joy Sdn Bhd" });
});

app.post("/api/auth/login", async (req, res) => {
  const username = text(req.body?.username).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password) throw new HttpError(400, "Username and password are required");
  if (username.length > 64 || password.length > 200) throw new HttpError(401, "Wrong username or password");
  loginLimiter.check(req.ip, username);

  const { rows } = await pool.query("SELECT * FROM users WHERE username = $1", [username]);
  const user = rows[0];
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    loginLimiter.failed(req.ip, username);
    await pool.query("INSERT INTO audit_log (username, action, details) VALUES ($1, 'login.failed', $2)", [username, JSON.stringify({ ip: req.ip })]).catch(() => {});
    throw new HttpError(401, "Wrong username or password");
  }
  loginLimiter.succeeded(req.ip, username);
  if (user.active === false) throw new HttpError(401, "This account has been switched off. Ask the owner.");
  await pool.query("UPDATE users SET last_login_at = now() WHERE id = $1", [user.id]);
  await pool.query("INSERT INTO audit_log (user_id, username, action) VALUES ($1, $2, 'login')", [user.id, user.username]);
  const emp = await pool.query("SELECT id FROM employees WHERE user_id = $1", [user.id]).catch(() => ({ rows: [] }));
  res.json({ token: signToken(user), user: { ...publicUser(user), employee_id: emp.rows[0]?.id ?? null } });
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT id FROM employees WHERE user_id = $1", [req.user.sub]).catch(() => ({ rows: [] }));
  res.json({ user: { ...publicUser(req.user), employee_id: rows[0]?.id ?? null } });
});

app.post("/api/auth/password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD || newPassword.length > 200) {
    throw new HttpError(400, `New password must be at least ${MIN_PASSWORD} characters`);
  }
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [req.user.sub]);
  if (!rows[0] || !(await bcrypt.compare(String(currentPassword || ""), rows[0].password_hash))) {
    throw new HttpError(400, "Current password is wrong");
  }
  // Bumping session_version signs out the account everywhere else; this device gets a fresh login.
  const { rows: updated } = await pool.query(
    "UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2 RETURNING id, username, role, session_version",
    [await bcrypt.hash(newPassword, 10), req.user.sub]
  );
  forgetUser(req.user.sub);
  await pool.query("INSERT INTO audit_log (user_id, username, action) VALUES ($1, $2, 'password.change')", [req.user.sub, req.user.username]);
  res.json({ ok: true, token: signToken(updated[0]) });
});

// Everything below needs a logged-in user.
app.use("/api", requireAuth);
app.use("/api", require("./routes/inventory"));
app.use("/api", require("./routes/suppliers"));
app.use("/api", require("./routes/invoices"));
app.use("/api", require("./routes/purchasing").router);
app.use("/api", require("./routes/menu"));
app.use("/api", require("./routes/hr"));
app.use("/api", require("./routes/payroll"));
app.use("/api", require("./routes/ops"));
app.use("/api", require("./routes/loyalty"));
app.use("/api", require("./routes/eotm"));
app.use("/api", require("./routes/cash"));
app.use("/api", require("./routes/admin"));

// ---------- fallbacks ----------

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

// Express 5 forwards rejected promises from async handlers here.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") err = new HttpError(400, "Invalid JSON body");
  if (err.type === "entity.too.large") err = new HttpError(413, "That file is too big (10 MB max)");
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Something went wrong on the server" : err.message });
});

if (require.main === module) {
  migrate()
    .catch((err) => {
      // Keep serving even if the update fails, so the existing app stays reachable.
      console.error("Database update failed:", err.message);
    })
    .finally(() => {
      app.listen(PORT, () => console.log(`Cafe management system running on http://localhost:${PORT}`));
      // Best effort: stop Render's free plan putting the app to sleep (see lib/keepAwake.js).
      setupKeepAwake(pool).catch((err) => console.error("Keep-awake:", err.message));
    });
}

module.exports = app;
