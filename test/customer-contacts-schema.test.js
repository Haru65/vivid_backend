const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureCustomerContacts } = require('../config/customerContactsSchema');

function database(table) {
  const queries = [];
  return {
    queries,
    async query(sql) {
      queries.push(sql);
      return { rows: table ? [table] : [] };
    },
  };
}

const existing = { app_role: 'vivid', can_manage: false, can_read: true, can_insert: true, can_delete: true, can_generate_id: true, indexed: true };

test('existing contacts table does not require index ownership at startup', async () => {
  for (const indexed of [true, false]) {
    const db = database({ ...existing, indexed });
    await ensureCustomerContacts(db);
    assert.equal(db.queries.length, 1);
    assert.match(db.queries[0], /FROM pg_class/);
  }
});

test('new databases and owners missing indexes still initialize contacts', async () => {
  for (const table of [null, { ...existing, can_manage: true, indexed: false }]) {
    const db = database(table);
    await ensureCustomerContacts(db);
    assert.match(db.queries[1], /CREATE TABLE IF NOT EXISTS customer_contacts/);
    assert.match(db.queries[1], /CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_name_email_idx/);
  }
});

test('unexpected database errors still fail initialization', async () => {
  await assert.rejects(ensureCustomerContacts({ query: async () => { throw new Error('connection failed'); } }), /connection failed/);
});
