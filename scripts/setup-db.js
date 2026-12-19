// Creates the tables and (optionally) the first admin account.
// Usage: npm run db:setup
//   Set ADMIN_USERNAME and ADMIN_PASSWORD in .env to create/update the admin user.
const bcrypt = require("bcryptjs");
const { pool, migrate } = require("../db");

async function main() {
  // An items table from an earlier version may hold duplicates (e.g. the import ran twice),
  // which would block the unique index below. List them so they can be cleaned up first.
  const { rows: existing } = await pool.query("SELECT to_regclass('items') IS NOT NULL AS present");
  if (existing[0].present) {
    const { rows: dups } = await pool.query(
      `SELECT min(cat) AS cat, min(name) AS name, count(*)::int AS copies FROM items
       GROUP BY lower(cat), lower(name) HAVING count(*) > 1 ORDER BY 1, 2`
    );
    if (dups.length) {
      console.error("These items appear more than once. Delete the extra copies, then run setup again:");
      for (const d of dups) console.error(`  ${d.cat} / ${d.name} (${d.copies} copies)`);
      process.exitCode = 1;
      return;
    }
  }

  await migrate();
  console.log("Tables are ready.");

  const username = (process.env.ADMIN_USERNAME || "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  if (username && password) {
    if (password.length < 8) throw new Error("ADMIN_PASSWORD must be at least 8 characters");
    await pool.query(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'admin')
       ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
      [username, await bcrypt.hash(password, 10)]
    );
    console.log(`Admin account "${username}" is ready.`);
  } else {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin'");
    if (!rows[0].n) {
      console.warn("No admin account yet. Set ADMIN_USERNAME and ADMIN_PASSWORD in .env and run this again.");
    }
  }
}

main()
  .catch((err) => {
    console.error("Setup failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
