-- Run once as the owner of customer_contacts after 039.
-- If the backend connects as a different role, replace vivid in both grants.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_name_phone_idx
  ON public.customer_contacts (customer_id, lower(name), phone);
CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_name_email_idx
  ON public.customer_contacts (customer_id, lower(name), lower(email));

GRANT SELECT, INSERT ON TABLE public.customer_contacts TO vivid;
GRANT USAGE ON SEQUENCE public.customer_contacts_id_seq TO vivid;
COMMIT;
