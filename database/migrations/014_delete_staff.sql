-- Staff profiles can be deleted. Payslips from approved or locked payrolls are kept
-- (they hold their own copy of the staff details), so they lose only the link.
ALTER TABLE payslips ALTER COLUMN employee_id DROP NOT NULL;
ALTER TABLE payslips DROP CONSTRAINT IF EXISTS payslips_employee_id_fkey;
ALTER TABLE payslips ADD CONSTRAINT payslips_employee_id_fkey
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL;
