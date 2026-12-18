-- Cafe-specific money in / money out choices for Cash flow.
-- Only replaces the first lists if nobody has changed them in Settings yet.

UPDATE settings SET value = '["Cash sales","Card terminal settlement","QR / DuitNow / e-wallet","GrabFood / Foodpanda / ShopeeFood payout","Catering & event orders","Customer deposit","Owner top-up","Refund from supplier","Other income"]', updated_at = now()
WHERE key = 'cash_in_categories'
  AND value = '["Cash sales","Card sales settlement","QR / e-wallet settlement","Delivery platform payout","Owner money in","Loan received","Refund received","Other income"]'::jsonb;

UPDATE settings SET value = '["Ingredients & groceries","Milk, dairy & drinks","Packaging & takeaway items","Ice","Gas","Cleaning supplies","Repairs & maintenance","Supplier payment","Staff salary & advance","Part-timer pay","Staff meals","Rent","Electricity & water","Internet & phone","Delivery / Lalamove","Marketing & ads","Bank & card charges","SST & tax","Owner drawing","Other"]', updated_at = now()
WHERE key = 'cash_out_categories'
  AND value = '["Petty cash expense","Supplier payment","Salaries & wages","Rent","Utilities","Bank charges","Tax & statutory","Loan repayment","Owner drawing","Other expense"]'::jsonb;
