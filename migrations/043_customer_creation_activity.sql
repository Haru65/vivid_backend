ALTER TABLE lead_activities
  ALTER COLUMN lead_id DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS lead_activities_activity_type_check,
  DROP CONSTRAINT IF EXISTS lead_activities_target_check,
  ADD CONSTRAINT lead_activities_activity_type_check
    CHECK (activity_type IN ('note', 'call', 'whatsapp', 'system', 'email', 'meeting', 'negotiation', 'approval_requested', 'approval', 'customer_created')),
  ADD CONSTRAINT lead_activities_target_check
    CHECK (lead_id IS NOT NULL OR (activity_type = 'customer_created' AND metadata->>'customer_id' IS NOT NULL));
