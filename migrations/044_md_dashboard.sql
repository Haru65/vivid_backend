BEGIN;
CREATE TABLE IF NOT EXISTS md_layouts (
 user_id bigint PRIMARY KEY REFERENCES users ON DELETE CASCADE, widgets jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS md_targets (
 user_id bigint REFERENCES users ON DELETE CASCADE, month date CHECK(extract(day from month)=1),
 amount numeric(14,2) NOT NULL CHECK(amount>=0), PRIMARY KEY(user_id,month)
);
CREATE TABLE IF NOT EXISTS md_events (
 id bigserial PRIMARY KEY, actor bigint REFERENCES users ON DELETE SET NULL, sheet_id integer,
 kind text NOT NULL, payload jsonb NOT NULL, reminder_day date, created_at timestamptz DEFAULT now(),
 UNIQUE(sheet_id, reminder_day)
);
ALTER TABLE leads ADD COLUMN IF NOT EXISTS expected_closing_date date;
ALTER TABLE estimation_requests ADD COLUMN IF NOT EXISTS estimation_due_date date;
CREATE TABLE IF NOT EXISTS lead_status_history (
 id bigserial PRIMARY KEY, lead_id integer REFERENCES leads ON DELETE CASCADE,
 status text NOT NULL, entered_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_status_latest ON lead_status_history(lead_id,id DESC);
CREATE OR REPLACE FUNCTION record_lead_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR OLD.lead_status IS DISTINCT FROM NEW.lead_status THEN
  INSERT INTO lead_status_history(lead_id,status) VALUES(NEW.id,NEW.lead_status);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS md_lead_entry ON leads;
CREATE TRIGGER md_lead_entry AFTER INSERT OR UPDATE OF lead_status ON leads FOR EACH ROW EXECUTE FUNCTION record_lead_entry();
ALTER TABLE po_closure_sheets ADD COLUMN IF NOT EXISTS approval_stage_at timestamptz;
CREATE OR REPLACE FUNCTION record_sheet_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN NEW.approval_stage_at=now(); END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS md_sheet_entry ON po_closure_sheets;
CREATE TRIGGER md_sheet_entry BEFORE INSERT OR UPDATE OF status ON po_closure_sheets FOR EACH ROW EXECUTE FUNCTION record_sheet_entry();
CREATE INDEX IF NOT EXISTS md_request_latest ON estimation_requests(lead_id,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS md_quote_latest ON quotations(lead_id,id DESC);
CREATE INDEX IF NOT EXISTS md_activity_latest ON lead_activities(lead_id,created_at DESC);
COMMIT;
