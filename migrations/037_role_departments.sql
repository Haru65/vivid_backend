BEGIN;
-- NULL preserves the workflow of roles created before department selection.
ALTER TABLE access_roles ADD COLUMN IF NOT EXISTS department TEXT;
ALTER TABLE access_roles DROP CONSTRAINT IF EXISTS access_roles_check;
ALTER TABLE access_roles ADD CONSTRAINT access_roles_check CHECK (
  (department IS NULL AND base_role IN ('admin','sales_head','salesperson','sales_engineer','presales')
    AND (role_key=base_role OR (role_key ~ '^custom_[0-9a-f-]{36}$' AND base_role <> 'admin')))
  OR (department IS NOT NULL AND role_key ~ '^custom_[0-9a-f-]{36}$' AND
    (department, base_role) IN (('sales','sales_engineer'),('estimation','estimation_engineer'),('presales','presales')))
);
ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_permission_key_check;
ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_permission_key_check CHECK (
  permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign','estimation.read','estimation.assign')
);
ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS user_permission_overrides_permission_key_check;
ALTER TABLE user_permission_overrides ADD CONSTRAINT user_permission_overrides_permission_key_check CHECK (
  permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign','estimation.read','estimation.assign')
);
COMMIT;
