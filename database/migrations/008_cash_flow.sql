-- Cash flow: cash and bank accounts, money in / out, bank-ins with proof, cash counts and bank balance checks.
-- Additive only.

CREATE TABLE IF NOT EXISTS cash_accounts (
  id              SERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'cash' CHECK (kind IN ('cash', 'bank')),
  bank_name       TEXT,
  account_no      TEXT,
  opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
  opening_date    DATE NOT NULL DEFAULT current_date,
  -- Supplier payments recorded on invoices with these methods count in this account.
  invoice_methods TEXT[] NOT NULL DEFAULT '{}',
  active          BOOLEAN NOT NULL DEFAULT true,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_accounts_name_uniq ON cash_accounts (lower(name));

CREATE TABLE IF NOT EXISTS cash_entries (
  id          SERIAL PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES cash_accounts(id),
  entry_date  DATE NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  category    TEXT NOT NULL,
  description TEXT,
  reference   TEXT,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  -- Both halves of a bank-in or transfer share the id of the money-out half.
  transfer_id INTEGER,
  check_id    INTEGER,
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cash_entries_account_idx ON cash_entries (account_id, entry_date);
CREATE INDEX IF NOT EXISTS cash_entries_transfer_idx ON cash_entries (transfer_id);

-- A cash count (cash accounts) or a bank statement balance (bank accounts) compared with the book.
CREATE TABLE IF NOT EXISTS cash_checks (
  id          SERIAL PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES cash_accounts(id),
  check_date  DATE NOT NULL,
  counted     NUMERIC(14,2) NOT NULL,
  expected    NUMERIC(14,2) NOT NULL,
  difference  NUMERIC(14,2) NOT NULL,
  adjusted    BOOLEAN NOT NULL DEFAULT false,
  note        TEXT,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cash_checks_account_idx ON cash_checks (account_id, check_date DESC);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS cash BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS verified_by TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;

INSERT INTO settings (key, value) VALUES
  ('cash_in_categories', '["Cash sales","Card sales settlement","QR / e-wallet settlement","Delivery platform payout","Owner money in","Loan received","Refund received","Other income"]'),
  ('cash_out_categories', '["Petty cash expense","Supplier payment","Salaries & wages","Rent","Utilities","Bank charges","Tax & statutory","Loan repayment","Owner drawing","Other expense"]'),
  ('cash_hold_limit', '2000')
ON CONFLICT (key) DO NOTHING;
