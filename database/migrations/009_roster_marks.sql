-- Roster day marks (Goda, 2026-12-18): a day on the roster can be marked
-- OFF-DAY, AL (annual leave), MC (medical leave) or UPL (unpaid leave) instead of a shift.
-- One mark per person per day. Roster display only; leave balances and payroll are not touched.
CREATE TABLE IF NOT EXISTS roster_marks (
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day          DATE NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('OFF', 'AL', 'MC', 'UPL')),
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, day)
);
CREATE INDEX IF NOT EXISTS roster_marks_day_idx ON roster_marks (day);
