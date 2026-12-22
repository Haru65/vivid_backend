BEGIN;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS allocated_by BIGINT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS team_members_allocator ON team_members(allocated_by);

-- Recover only the most recent addition, ignoring edits that retained a member.
WITH additions AS (
  SELECT DISTINCT ON (a.entity_key, m.member_id)
    a.entity_key, m.member_id, a.actor_id
  FROM access_audit a
  CROSS JOIN LATERAL jsonb_array_elements_text(a.new_value->'members') AS m(member_id)
  WHERE a.entity='team'
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(a.previous_value->'members') AS old(member_id)
      WHERE old.member_id=m.member_id
    )
  ORDER BY a.entity_key, m.member_id, a.id DESC
)
UPDATE team_members tm SET allocated_by=a.actor_id
FROM additions a JOIN users u ON u.id=a.actor_id
WHERE tm.team_id::text=a.entity_key AND tm.user_id::text=a.member_id AND tm.allocated_by IS NULL;
COMMIT;
