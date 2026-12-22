BEGIN;
-- Resolve legacy name-only ownership once. Profile edits must never grant access.
-- Leave ambiguous names for administrators and keep the original leads unchanged.
DO $migration$
BEGIN
  IF to_regclass('legacy_lead_owners') IS NULL THEN
    CREATE TABLE legacy_lead_owners (
      lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL
    );
    INSERT INTO legacy_lead_owners(lead_id,user_id,original_name)
    SELECT l.id, min(u.id), l.assigned_to
    FROM leads l JOIN users u ON trim(concat_ws(' ',u.first_name,u.last_name))=trim(l.assigned_to)
    WHERE l.sales_owner_id IS NULL AND trim(l.assigned_to)<>''
    GROUP BY l.id,l.assigned_to HAVING count(*)=1;
  END IF;
END
$migration$;
CREATE INDEX IF NOT EXISTS legacy_lead_owners_user ON legacy_lead_owners(user_id);
CREATE TABLE IF NOT EXISTS teams (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL CHECK (btrim(name) <> ''),
  department VARCHAR(100) NOT NULL CHECK (btrim(department) <> ''),
  manager_id BIGINT NOT NULL REFERENCES users(id),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teams_active_manager ON teams(manager_id) WHERE is_active;
CREATE TABLE IF NOT EXISTS team_members (
  id BIGSERIAL PRIMARY KEY,
  team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(team_id,user_id)
);
CREATE INDEX IF NOT EXISTS team_members_by_user ON team_members(user_id);
CREATE TABLE IF NOT EXISTS role_permissions (
  id BIGSERIAL PRIMARY KEY,
  role VARCHAR(100) NOT NULL CHECK (role IN ('admin','sales_head','salesperson','sales_engineer','presales')),
  permission_key TEXT NOT NULL CHECK (permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign')),
  scope TEXT NOT NULL CHECK (scope IN ('ALL','TEAM','SELF','NONE')),
  legacy_task_visibility BOOLEAN NOT NULL DEFAULT FALSE CHECK (NOT legacy_task_visibility OR
    (permission_key='tasks.read' AND scope='ALL' AND role IN ('presales','sales_head'))),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(role,permission_key)
);
CREATE TABLE IF NOT EXISTS user_permission_overrides (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_key TEXT NOT NULL CHECK (permission_key IN ('leads.read','leads.assign','tasks.read','tasks.assign')),
  scope TEXT NOT NULL CHECK (scope IN ('ALL','TEAM','SELF','NONE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id,permission_key)
);
CREATE TABLE IF NOT EXISTS access_audit (
  id BIGSERIAL PRIMARY KEY, actor_id BIGINT NOT NULL, entity TEXT NOT NULL, entity_key TEXT NOT NULL,
  previous_value JSONB, new_value JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_audit_entity ON access_audit(entity,entity_key,created_at);
CREATE INDEX IF NOT EXISTS leads_sales_owner_scope ON leads(sales_owner_id);
CREATE INDEX IF NOT EXISTS visit_tasks_owner_scope ON visit_tasks((COALESCE(assigned_to_user_id,created_by_user_id)));
INSERT INTO role_permissions(role,permission_key,scope,legacy_task_visibility)
SELECT r,k,CASE WHEN r IN ('salesperson','sales_engineer') THEN 'SELF' ELSE 'ALL' END,
       k='tasks.read' AND r IN ('sales_head','presales')
FROM unnest(ARRAY['admin','sales_head','presales','salesperson','sales_engineer']) r
CROSS JOIN unnest(ARRAY['leads.read','leads.assign','tasks.read','tasks.assign']) k
ON CONFLICT DO NOTHING;
COMMIT;
