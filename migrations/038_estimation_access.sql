BEGIN;
ALTER TABLE access_roles DROP CONSTRAINT IF EXISTS access_roles_check;
ALTER TABLE access_roles ADD CONSTRAINT access_roles_check CHECK (
  (department IS NULL AND role_key=base_role AND base_role IN ('estimation_head','estimation_manager','estimation_engineer'))
  OR (department IS NULL AND base_role IN ('admin','sales_head','salesperson','sales_engineer','presales')
    AND (role_key=base_role OR (role_key ~ '^custom_[0-9a-f-]{36}$' AND base_role <> 'admin')))
  OR (department IS NOT NULL AND role_key ~ '^custom_[0-9a-f-]{36}$' AND
    (department, base_role) IN (('sales','sales_engineer'),('estimation','estimation_engineer'),('presales','presales')))
);
ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_permission_key_check;
ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_permission_key_check CHECK (
  permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign','estimation.read','estimation.assign','frontsheet.read','reports.read')
);
ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS user_permission_overrides_permission_key_check;
ALTER TABLE user_permission_overrides ADD CONSTRAINT user_permission_overrides_permission_key_check CHECK (
  permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign','estimation.read','estimation.assign','frontsheet.read','reports.read')
);
INSERT INTO access_roles(role_key,name,base_role) VALUES
  ('estimation_head','Estimation Head','estimation_head'),
  ('estimation_manager','Estimation Manager','estimation_manager'),
  ('estimation_engineer','Estimation Engineer','estimation_engineer')
ON CONFLICT (role_key) DO NOTHING;

INSERT INTO role_permissions(role,permission_key,scope)
SELECT role_key, permission_key, CASE
  WHEN permission_key='estimation.read' THEN CASE WHEN role_key='estimation_engineer' THEN 'SELF' ELSE 'ALL' END
  WHEN permission_key='estimation.assign' AND role_key<>'estimation_engineer' THEN 'ALL'
  WHEN role_key='estimation_head' THEN 'ALL'
  ELSE 'NONE' END
FROM access_roles CROSS JOIN unnest(ARRAY['estimation.read','estimation.assign','frontsheet.read','reports.read']) AS permission_key
WHERE role_key IN ('estimation_head','estimation_manager','estimation_engineer')
ON CONFLICT (role,permission_key) DO NOTHING;
COMMIT;
