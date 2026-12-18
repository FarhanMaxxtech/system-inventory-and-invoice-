-- Roster: OFFICE day mark (Goda, 2026-12-18). Counts as a normal 9-hour day on the roster.
ALTER TABLE roster_marks DROP CONSTRAINT IF EXISTS roster_marks_kind_check;
ALTER TABLE roster_marks ADD CONSTRAINT roster_marks_kind_check CHECK (kind IN ('OFFICE', 'OFF', 'AL', 'MC', 'UPL'));
