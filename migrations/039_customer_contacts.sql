CREATE TABLE IF NOT EXISTS customer_contacts (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  phone VARCHAR(10) NOT NULL CHECK (phone ~ '^[0-9]{10}$'),
  email VARCHAR(255) NOT NULL,
  designation VARCHAR(255),
  department VARCHAR(100),
  created_by_user_id BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_name_phone_idx
  ON customer_contacts (customer_id, lower(name), phone);
CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_name_email_idx
  ON customer_contacts (customer_id, lower(name), lower(email));
