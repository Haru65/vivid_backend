-- Apply as the table owner with the API stopped, before starting the new build.
BEGIN;

ALTER TABLE leads DROP COLUMN IF EXISTS lead_source;

UPDATE system_settings
SET value = value - 'lead_sources', updated_at = CURRENT_TIMESTAMP
WHERE key = 'masters' AND value ? 'lead_sources';

UPDATE leads SET raw_data = raw_data - 'lead_source'
WHERE jsonb_typeof(raw_data) = 'object' AND raw_data ? 'lead_source';

UPDATE lead_change_requests
SET before_snapshot = (before_snapshot - 'lead_source') #- '{raw_data,lead_source}',
    proposed_snapshot = (proposed_snapshot - 'lead_source') #- '{raw_data,lead_source}',
    changes = changes - 'lead_source'
WHERE before_snapshot ? 'lead_source' OR proposed_snapshot ? 'lead_source'
   OR before_snapshot->'raw_data' ? 'lead_source' OR proposed_snapshot->'raw_data' ? 'lead_source'
   OR changes ? 'lead_source';

UPDATE lead_activities
SET metadata = (metadata - 'lead_source') #- '{changes,lead_source}'
WHERE metadata ? 'lead_source' OR metadata->'changes' ? 'lead_source';

COMMIT;
