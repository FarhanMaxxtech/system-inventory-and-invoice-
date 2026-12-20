# Cheevit Cheeva café management system

A web app for running the café: stock, suppliers, invoices and expenses, with a dashboard and reports.
It grew out of the CCROW inventory app and keeps all of its data. It is being built in stages from the
*Cheevit Cheeva Café Management System Specification*.

**Stage 1 (this version)**

- **Roles**: Owner/Admin, Outlet manager, Storekeeper, Finance, HR, Cashier, Kitchen/Barista (plus older "staff").
  Kitchen and cashier accounts never see costs, invoices or finance. Switched-off accounts are locked out at once.
- **Stock**: SKU/barcode, item type, storage location, supplier, purchase unit and conversion (e.g. 1 carton = 20 blocks),
  reorder/max levels, batch, expiry, allergen/handling notes. Weighted-average cost and stock value in RM.
  Stock out by type (used, issued to a department, staff meal, sampling…) and waste by reason (spoilage, breakage,
  expired, prep loss…). Items are archived, never deleted. Every change is an entry in the stock ledger.
- **Stock counts**: full or by category/area, blind counting, variance in units and RM, manager approval posts
  adjustments to the ledger.
- **Suppliers**: directory with terms, delivery days, tax numbers, bank details (finance/owner only), spend and balance.
- **Invoices & expenses**: take a photo or upload PDFs/images (several pages or a whole batch). Text is read in the
  browser (OCR) and fills in supplier, invoice number, dates, totals, tax and lines, highlighted for checking next to
  the scan. Lines are matched to stock items (and remembered per supplier). Duplicate detection, price-change flags,
  review → approval → posting, optional stock receipt with cost update, payments (partial, method, proof),
  receipts that are already paid, credit notes, voiding with stock reversal.
- **Owner dashboard**, **15 reports** (stock on hand, valuation, ledger, low stock with reorder suggestions, expiry,
  wastage, count variance, price history, invoice register, expenses by category, monthly expenses, supplier spend,
  payables ageing, payments, tax summary, exceptions) with print/PDF and CSV for Excel.
- **Audit log** of logins, edits, approvals, payments and settings changes. **Settings** for business name,
  thresholds, expense categories and departments.

**Stage 2: purchasing**

- **Reorder suggestions** from low-stock levels, the last 30 days of use, supplier lead times and what is already on order;
  tick and create one draft purchase order per supplier.
- **Purchase orders**: draft → approval (orders above a set amount need a manager) → sent → part received → completed,
  cancel or close, printable PO for the supplier.
- **Deliveries (goods received notes)**: receive against a PO or without one, partial deliveries stay on order,
  rejected/damaged goods with reasons, batch and expiry, substitutions, photo of the delivery order. Unusual deliveries
  (no PO, more than ordered, price change, substitution) wait for a manager before stock is added.
- **Invoice matching**: an invoice with a PO number is linked to the order and compared with what was ordered and
  received (quantity and price). Stock already added by a delivery is never added again by the invoice.
- **Supplier scores** (on time, complete, rejected, price kept) and reports for open orders, deliveries and supplier performance.

**Stage 3: menu, recipes and costing** (no POS: sales do not take stock out automatically)

- **Menu** with categories, prices, availability and seasonal items.
- **Recipes** for menu items and for prep items (syrups, sauces, cooked toppings), with waste % per ingredient,
  yield, portion note and method. Saving a change adds a new version with a start date; old versions are kept.
- **Costing**: cost per serving from the ingredients' average cost, food cost %, margin, a suggested price at the
  target food cost % (Settings), and flags when an item is above target or its ingredients have gone up in price.
  Menu costing report with print/CSV.
- **Prep batches**: "Make a batch" takes the ingredients out of stock and adds the prep item at its real cost.

**Stage 4: staff and Malaysian payroll**

- **Staff records**: personal and job details, employment type, pay basis (monthly, daily, hourly), fixed allowances, bank,
  EPF/SOCSO/tax numbers and tax profile (TP1 reliefs, TP3 previous employer, zakat). Salary, job and contract changes are
  kept as dated history. Restricted files (contract, IC/permit, certificates, MCs). Bank and pay are hidden from managers.
- **Roster**: weekly grid by staff and day, leave and public holidays shown, copy last week, print.
- **Clock in/out**: on "My work" (own login) or on a shared counter tablet with a PIN. Lateness, early leaving, hours and
  overtime are worked out against the roster. Managers fix missed punches, handle correction requests and approve days.
- **Leave**: Employment Act minimum entitlements by years of service (editable), annual leave pro-rated in the first year,
  balances and adjustments, requests from staff with MC upload, approval, cancellation.
- **Payroll**: monthly run from salary, approved attendance (overtime 1.5x, rest day and public holiday rates) and unpaid
  leave, plus bonuses, commission, allowances and deductions. EPF (Third Schedule bands, by citizenship and age), SOCSO
  (incl. 24-hour protection from June 2026), EIS and PCB (LHDN computerised formula with year-to-date figures). Checks
  for missing details, minimum wage, overtime limit and big changes. Draft → approve → lock; payslips (print/PDF) for
  staff once locked; bank, EPF, SOCSO/EIS, PCB and journal CSVs; payroll reports.
- **Rates** are versioned tables with start dates (Payroll → Rates), not fixed in the code. Check them against the
  official KWSP, PERKESO and LHDN tables before the first real payroll, and every year.

**Stage 5: operations, customers and Employee of the Month**

- **Checklists**: opening, closing and cleaning lists (daily, weekly or monthly) ticked on a phone; anything not done needs
  a note; a manager marks them as checked. Lists are editable under Operations → Checklist setup.
- **Temperatures**: fridges, freezers and hot holding with safe ranges; an out-of-range reading needs the action taken
  and shows on the dashboard until sorted.
- **Equipment**: register with supplier, warranty and service interval; breakdowns (anyone can report), repairs and
  services with cost and photos; service-due and broken alerts; maintenance cost report.
- **Incidents** (customer, safety, food safety, equipment) from anyone, followed up by a manager.
- **Training records** per staff member with expiry dates; training matrix report.
- **Customers and loyalty** (no POS: staff record visits at the counter): members with phone, birthday month and
  consent for offers; points per RM, tiers, referral and birthday bonuses; using points or turning them into vouchers;
  campaign vouchers with one-time codes; "remove their details" for PDPA requests.
- **Customer feedback** (compliments, complaints, suggestions) naming staff; complaints stay open until a manager records
  what was done.
- **Employee of the Month**: each month's scores come from the records (attendance, feedback, nominations, checklists,
  incidents, roster, training) with the evidence shown; managers fill gaps or override with a written reason; staff
  nominate colleagues, see their own breakdown and can ask for a correction; tie-break rule, provisional new starters,
  owner approval with award and announcement, history report. Weights are in Settings.

Database updates run automatically when the server starts (`database/migrations/`). They only add tables and
columns, so existing data is kept.

## Requirements

- Node.js 18 or newer
- A PostgreSQL database (a free Supabase project works)

## Setup

```bash
npm install
cp .env.example .env        # then edit .env
npm run db:setup            # creates the tables and the admin account
npm run db:seed             # optional: loads the starting stock list (50 items)
npm start
```

Open <http://localhost:3000> and sign in with the `ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`.
Change the password from the **Password** button after your first login, and add staff accounts
on the **Users** tab.

### `.env` settings

| Setting | What it is |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. In Supabase: **Project Settings → Database → Connection string → URI** (use the pooler URI if your network has no IPv6). |
| `JWT_SECRET` | Long random string used to sign logins. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | The admin account that `npm run db:setup` creates or resets. |
| `PORT` | Web server port (default `3000`). |
| `EXPIRY_WARNING_DAYS` | How many days ahead to flag expiring items (default `14`). |
| `DATABASE_SSL` | Optional. `true`/`false` to force SSL; it is turned on automatically for Supabase. |

Forgot the admin password? Set a new `ADMIN_PASSWORD` in `.env` and run `npm run db:setup` again.
It never deletes data.

## Commands

| Command | Does |
| --- | --- |
| `npm start` | Runs the app. |
| `npm run dev` | Runs the app and restarts it when files change. |
| `npm run db:setup` | Creates or upgrades the tables and creates/resets the admin account. Safe to re-run. |
| `npm run db:seed` | Adds the starting stock list from `database/seed-items.sql`. Skips items that already exist. |
| `npm run import -- backup.json` | Imports a JSON backup from the command line (same as **Import** in the app). |
| `npm test` | Runs the API tests. Needs a **throwaway** database: `TEST_DATABASE_URL=postgresql://… npm test` (the tests wipe its tables). |

## Backup file format

```json
{ "items": [ { "cat": "Dairies", "name": "Cream Cheese", "unit": "pcs", "qty": 8, "min": 5, "exp": "2027-01-31" } ] }
```

`exp` is optional (`YYYY-MM-DD`). Items are matched by category + name, ignoring upper/lower case.

## Project layout

```
server.js               Express app and REST API
db.js                   Postgres connection pool
public/                 The web app (index.html, app.js, styles.css)
database/schema.sql     Original tables
database/migrations/    Additive upgrades, applied on start
lib/ routes/            Server logic per area
public/js/              One file per screen
database/seed-items.sql Starting stock list
scripts/                setup-db, seed-items, import-backup
test/api.test.js        API tests
```

## API

All endpoints except `/api/health` and `/api/auth/login` need an `Authorization: Bearer <token>` header.

| Method & path | Who | Purpose |
| --- | --- | --- |
| `GET /api/health` | anyone | Server and database status |
| `POST /api/auth/login` | anyone | `{username, password}` → `{token, user}` |
| `GET /api/auth/me` | user | Current user |
| `POST /api/auth/password` | user | `{currentPassword, newPassword}` |
| `GET /api/items` | user | All items |
| `GET /api/summary` | user | Counts for the dashboard |
| `POST /api/items/:id/adjust` | user | `{change, reason, note}`; `change` is + for stock in, − for out |
| `GET /api/movements?limit=&item_id=` | user | Stock history |
| `GET /api/export` | user | JSON backup |
| `POST /api/items`, `PUT /api/items/:id`, `DELETE /api/items/:id` | admin | Manage items |
| `POST /api/import` | admin | Import a backup |
| `GET/POST /api/users`, `DELETE /api/users/:id` | admin | Manage users |

## Security

- Logins: passwords are stored as bcrypt hashes and must be 8+ characters. After 8 wrong passwords for one username (or 40 from one network) in 15 minutes, logins from there wait 15 minutes. Changing or resetting a password signs that person out on every other device.
- Every API address except the health check, login and company name needs a valid login, and each one checks the person's role.
- The page may only run this app's own scripts (Content-Security-Policy), can't be shown inside another site's frame, and no other website can call the API.
- Supabase's own public data API is switched off for this app's tables: on every start the server turns on row level security for all tables in `public` and removes the `anon` / `authenticated` roles' rights. The app talks to Postgres directly, so it is not affected.
- Keep `.env` out of Git (it is in `.gitignore`). If `DATABASE_URL`, `JWT_SECRET` or a Supabase key was ever shared, change it: a new `JWT_SECRET` on Render signs everyone out once; a new database password goes into Supabase and Render's `DATABASE_URL`.

## Deploying

Any Node host works (Render, Railway, Fly.io, a VPS). Set the same environment variables as in
`.env`, run `npm run db:setup` once, and use `npm start` as the start command.

## Keeping the free Supabase database awake

Supabase pauses free projects after 7 days with no activity. The GitHub Actions
workflow in `.github/workflows/supabase-keepalive.yml` runs twice a week (Monday
and Thursday). It calls the live app's `/api/health`, which queries the database,
so no setup is needed. Optionally, add a `DATABASE_URL` repository secret (the
Session pooler string Render uses) and it will also query the database directly.

You can run it by hand from the Actions tab ("Supabase keep-alive" > Run workflow).

## Keeping the app awake on Render's free plan

Render's free plan puts the app to sleep after about 15 minutes with no visits, and the
next login then waits 30-60 seconds. To stop that, the app asks Supabase to visit its
`/api/health` every 10 minutes, using Supabase's free built-in scheduler (`pg_cron`) and
web requests (`pg_net`). This is set up automatically each time the app starts on Render
(see `lib/keepAwake.js`); the Render log shows "Keep-awake: database will visit ...".

- An app that never sleeps uses about 744 of Render's 750 free hours a month, so this
  only fits if it is the only free Render service on the account.
- GitHub Actions is not used for this: the repository is private, and a run every
  10 minutes would need about 4,300 of the 2,000 free minutes a month.
- To change the address, set `KEEP_AWAKE_URL`. To remove the scheduled visit, set
  `KEEP_AWAKE=off` and restart.
