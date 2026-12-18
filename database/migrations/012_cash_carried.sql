-- Bank-ins remember the cash carried to the next bank-in (drawer cash left after the float and the amount banked).
ALTER TABLE cash_entries ADD COLUMN IF NOT EXISTS carried NUMERIC(14,2);
-- Earlier bank-ins wrote it into the note: copy it into the new column and tidy the note.
UPDATE cash_entries
SET carried = substring(description FROM 'RM ([0-9]+\.[0-9]{2}) carried to next bank-in')::numeric,
    description = NULLIF(regexp_replace(description, ',? ?RM [0-9]+\.[0-9]{2} carried to next bank-in', ''), '')
WHERE transfer_id IS NOT NULL AND carried IS NULL AND description ~ 'RM [0-9]+\.[0-9]{2} carried to next bank-in';
UPDATE cash_entries SET carried = 0
WHERE transfer_id IS NOT NULL AND carried IS NULL AND category = 'Bank in';
