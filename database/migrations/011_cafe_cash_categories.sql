-- Cafe-specific money in / money out choices for Cash flow.
-- Only replaces the first lists if nobody has changed them in Settings yet.

UPDATE settings SET value = '["Cash sales","Card terminal settlement","QR / DuitNow / e-wallet","GrabFood / Foodpanda / ShopeeFood payout","Catering & event orders","Customer deposit","Owner top-up","Refund from supplier","Other income"]', updated_at = now()
WHERE key = 'cash_in_categories'
  AND value = '["Cash sales","Card sales settlement","QR / e-wallet settlement","Delivery platform payout","Owner money in","Loan received","Refund received","Other income"]'::jsonb;

UPDATE settings SET value = '["Ingredients & groceries","Milk, dairy & drinks","Packaging & takeaway items","Ice","Gas","Cleaning supplies","Repairs & maintenance","Supplier payment","Staff salary & advance","Part-timer pay","Staff meals","Rent","Electricity & water","Internet & phone","Delivery / Lalamove","Marketing & ads","Bank & card charges","SST & tax","Owner drawing","Other"]', updated_at = now()
WHERE key = 'cash_out_categories'
  AND value = '["Petty cash expense","Supplier payment","Salaries & wages","Rent","Utilities","Bank charges","Tax & statutory","Loan repayment","Owner drawing","Other expense"]'::jsonb;

-- Float: cash that always stays in the drawer and is never banked in.
ALTER TABLE cash_accounts ADD COLUMN IF NOT EXISTS float_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (float_amount >= 0);
UPDATE cash_accounts SET float_amount = 200 WHERE kind = 'cash' AND float_amount = 0 AND lower(name) LIKE '%drawer%';
-- Bank-ins are made in round amounts (multiples of this many RM); the rest carries to the next bank-in.
INSERT INTO settings (key, value) VALUES ('cash_bankin_step', '5') ON CONFLICT (key) DO NOTHING;
