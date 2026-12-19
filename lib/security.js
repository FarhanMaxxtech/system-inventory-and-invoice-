// Security helpers: browser safety headers, login attempt limits and locking Supabase's public data API.
const { HttpError } = require("./core");

// ---------- browser safety headers ----------

// The page may only run this app's own scripts. Nothing from other websites can be loaded or framed,
// so an injected <script> or a look-alike page wrapping the app in a frame does nothing.
const CSP = [
  "default-src 'self'",
  // OCR (invoice scanning) runs as WebAssembly in a background worker started from a blob: address.
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  // Uploaded PDFs are previewed in a frame from a blob: address.
  "frame-src 'self' blob:",
  "object-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function securityHeaders(req, res, next) {
  res.set({
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), microphone=(), payment=(), usb=(), camera=(self)",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  // Browsers that have seen the site over HTTPS stay on HTTPS for a year.
  if (req.secure) res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  // Data from the API is never kept in shared caches or the browser's back/forward cache.
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
}

// ---------- login attempt limits ----------

// After too many wrong passwords, that username (from that network) and that network as a whole
// must wait before trying again. This stops someone guessing passwords by trying thousands of them.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_USER = 8; // wrong passwords for one username from one network
const MAX_PER_IP = 40; // wrong passwords from one network, any username
const fails = new Map(); // key -> { count, until }

function hit(key) {
  const now = Date.now();
  const f = fails.get(key);
  if (!f || f.until < now) fails.set(key, { count: 1, until: now + WINDOW_MS });
  else f.count++;
}
function blockedFor(key, max) {
  const f = fails.get(key);
  if (!f || f.until < Date.now() || f.count < max) return 0;
  return Math.ceil((f.until - Date.now()) / 60000);
}
// Old entries are dropped now and then so the list never grows without limit.
setInterval(() => {
  const now = Date.now();
  for (const [k, f] of fails) if (f.until < now) fails.delete(k);
}, 5 * 60 * 1000).unref();

const loginLimiter = {
  check(ip, username) {
    const mins = Math.max(blockedFor(`u:${ip}:${username}`, MAX_PER_USER), blockedFor(`ip:${ip}`, MAX_PER_IP));
    if (mins) throw new HttpError(429, `Too many wrong tries. Please wait ${mins} minute${mins === 1 ? "" : "s"} and try again.`);
  },
  failed(ip, username) {
    hit(`u:${ip}:${username}`);
    hit(`ip:${ip}`);
  },
  succeeded(ip, username) {
    fails.delete(`u:${ip}:${username}`);
  },
  reset: () => fails.clear(),
};

// ---------- Supabase public data API ----------

// Supabase publishes every table in the "public" schema through its own web API (PostgREST), reachable
// by anyone holding the project's "anon" key. This app never uses that API: it talks to the database
// directly. So row level security is switched on for every table (with no rules, that API sees nothing)
// and the API's roles lose their table rights. The app's own database user owns the tables and is not affected.
// Runs after every database update, so new tables are covered too. Does nothing on plain Postgres.
async function lockPublicApi(db) {
  await db.query(`DO $$
    DECLARE t record;
    BEGIN
      FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
                 AND pg_get_userbyid(c.relowner) = current_user
      LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        BEGIN
          REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
          REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
          REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'Could not remove Supabase API rights: %', SQLERRM;
        END;
      END IF;
    END $$`);
}

module.exports = { securityHeaders, loginLimiter, lockPublicApi, CSP };
