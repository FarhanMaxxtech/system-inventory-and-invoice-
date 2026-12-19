-- Goda banks in round tens (100, 110, 120...): bank-in step RM 10.
UPDATE settings SET value = '10', updated_at = now() WHERE key = 'cash_bankin_step';
INSERT INTO settings (key, value) VALUES ('cash_bankin_step', '10') ON CONFLICT (key) DO NOTHING;
