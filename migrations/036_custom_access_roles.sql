-- Apply after 035 as the database owner. Existing user and permission values stay intact.
BEGIN;
CREATE TABLE IF NOT EXISTS access_roles (
  role_key VARCHAR(100) PRIMARY KEY,
  name VARCHAR(80) NOT NULL CHECK (btrim(name) <> ''),
  base_role VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (role_key, base_role),
  CHECK ((role_key=base_role AND base_role IN ('admin','sales_head','salesperson','sales_engineer','presales'))
    OR (role_key ~ '^custom_[0-9a-f-]{36}$' AND base_role IN ('sales_head','salesperson','sales_engineer','presales')))
);
CREATE UNIQUE INDEX IF NOT EXISTS access_roles_unique_name ON access_roles(lower(btrim(name)));
INSERT INTO access_roles(role_key,name,base_role) VALUES
  ('admin','Admin','admin'), ('sales_head','Sales Head','sales_head'),
  ('salesperson','Salesperson','salesperson'), ('sales_engineer','Sales Engineer','sales_engineer'),
  ('presales','Presales','presales')
ON CONFLICT (role_key) DO NOTHING;

ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_role_check;
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_role VARCHAR(100);
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='role_permissions'::regclass AND conname='role_permissions_access_role_fk') THEN
    ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_access_role_fk
      FOREIGN KEY(role) REFERENCES access_roles(role_key);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='users'::regclass AND conname='users_access_role_fk') THEN
    ALTER TABLE users ADD CONSTRAINT users_access_role_fk
      FOREIGN KEY(access_role,role) REFERENCES access_roles(role_key,base_role);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vivid') THEN
    GRANT SELECT, INSERT ON access_roles TO vivid;
  END IF;
END
$migration$;
CREATE INDEX IF NOT EXISTS users_access_role_idx ON users(access_role) WHERE access_role IS NOT NULL;
COMMIT;
