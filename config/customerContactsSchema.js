const { readFileSync } = require('node:fs');

async function ensureCustomerContacts(db) {
  // PostgreSQL checks ownership even for CREATE INDEX IF NOT EXISTS.
  const { rows: [table] } = await db.query(`
    SELECT current_user AS app_role, pg_has_role(c.relowner, 'USAGE') AS can_manage,
           has_table_privilege(c.oid, 'SELECT') AS can_read,
           has_table_privilege(c.oid, 'INSERT') AS can_insert,
           has_table_privilege(c.oid, 'DELETE') AS can_delete,
           has_sequence_privilege(to_regclass('customer_contacts_id_seq'), 'USAGE') AS can_generate_id,
           to_regclass('customer_contacts_name_phone_idx') IS NOT NULL
             AND to_regclass('customer_contacts_name_email_idx') IS NOT NULL AS indexed
    FROM pg_class c WHERE c.oid = to_regclass('customer_contacts')
  `);
  if (!table || (table.can_manage && !table.indexed)) {
    await db.query(readFileSync(require.resolve('../migrations/039_customer_contacts.sql'), 'utf8'));
  }
  if (table && !table.can_delete) {
    console.warn(`Contact deletion unavailable for role ${table.app_role}. Run migrations/041_customer_contact_delete.sql as the table owner for this role.`);
  }
  if (table && (!table.can_read || !table.can_insert || !table.can_generate_id || (!table.indexed && !table.can_manage))) {
    console.warn(`Customer contact permissions or indexes are incomplete for role ${table.app_role}. Run migrations/040_customer_contacts_access.sql as the table owner for this role.`);
  }
}

module.exports = { ensureCustomerContacts };
