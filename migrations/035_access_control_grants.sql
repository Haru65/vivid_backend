-- Run as the table owner after 033 and 034. The local backend connects as vivid.
-- Keep ownership with the migration role. Repeating these grants is safe.
BEGIN;
GRANT USAGE ON SCHEMA public TO vivid;
GRANT SELECT ON public.legacy_lead_owners TO vivid;
GRANT SELECT, INSERT, UPDATE ON public.teams, public.role_permissions TO vivid;
GRANT SELECT, INSERT, DELETE ON public.team_members TO vivid;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_permission_overrides TO vivid;
GRANT INSERT ON public.access_audit TO vivid;
GRANT USAGE ON SEQUENCE
  public.teams_id_seq, public.team_members_id_seq, public.role_permissions_id_seq,
  public.user_permission_overrides_id_seq, public.access_audit_id_seq
TO vivid;
COMMIT;
