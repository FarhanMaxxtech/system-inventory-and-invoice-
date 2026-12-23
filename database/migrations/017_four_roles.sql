-- Four roles only: admin, manager, supervisor, staff. Older ones move to the closest role with less access.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = CASE WHEN role = 'storekeeper' THEN 'supervisor' ELSE 'staff' END
WHERE role NOT IN ('admin', 'manager', 'supervisor', 'staff');
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'manager', 'supervisor', 'staff'));
