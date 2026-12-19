require("dotenv").config({ quiet: true });

const { Pool, types } = require("pg");

// Return NUMERIC columns as JS numbers and DATE columns as plain YYYY-MM-DD strings.
types.setTypeParser(types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));
types.setTypeParser(types.builtins.DATE, (v) => v);

if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Copy .env.example to .env and fill in your Postgres/Supabase connection string."
  );
  process.exit(1);
}

function sslOption(url) {
  const flag = (process.env.DATABASE_SSL || "").toLowerCase();
  if (flag === "true") return { rejectUnauthorized: false };
  if (flag === "false") return false;
  // Supabase (and most hosted Postgres) requires SSL; local databases usually don't.
  return /supabase\.(co|com)|sslmode=require/.test(url) ? { rejectUnauthorized: false } : false;
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslOption(process.env.DATABASE_URL),
  max: Number(process.env.DATABASE_POOL_SIZE) || 8,
  // The database is far from the server, so opening a connection is slow (several round trips).
  // Keep connections open between clicks instead of closing them after 10 idle seconds.
  idleTimeoutMillis: 5 * 60 * 1000,
  keepAlive: true,
});

// A connection the database closes while idle must not crash the server (a crash means a slow restart).
pool.on("error", (err) => console.error("Database connection dropped:", err.message));

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withTransaction };

// Applies database/schema.sql and every database/migrations/*.sql file that has not run yet.
// All files are additive and safe to re-run; an advisory lock stops two servers migrating at once.
async function migrate({ log = console.log } = {}) {
  const fs = require("fs");
  const path = require("path");
  const dir = path.join(__dirname, "database");
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(fs.readFileSync(path.join(dir, "schema.sql"), "utf8"));
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
    );
    const { rows } = await client.query("SELECT name FROM schema_migrations");
    const done = new Set(rows.map((r) => r.name));
    const files = fs.readdirSync(path.join(dir, "migrations")).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query("BEGIN");
      try {
        await client.query(fs.readFileSync(path.join(dir, "migrations", file), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        log(`Database updated: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }
    // Keep Supabase's public data API shut, including for tables added by the files above.
    await require("./lib/security").lockPublicApi(client);
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
}

module.exports.migrate = migrate;
