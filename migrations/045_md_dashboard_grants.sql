-- Apply as the owner of the tables from 044. The local CRM connects as vivid.
-- No ownership changes or grants to CRM end users are needed.
BEGIN;
GRANT SELECT, INSERT, UPDATE ON TABLE public.md_layouts, public.md_targets TO vivid;
-- Lead inserts and status transitions write through the md_lead_entry trigger.
GRANT SELECT, INSERT ON TABLE public.lead_status_history TO vivid;
-- Reminder deduplication returns only the affected sheet IDs.
GRANT INSERT, SELECT (sheet_id) ON TABLE public.md_events TO vivid;
GRANT USAGE ON SEQUENCE public.md_events_id_seq, public.lead_status_history_id_seq TO vivid;
COMMIT;
