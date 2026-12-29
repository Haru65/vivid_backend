const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

function mock(relativePath, exports) {
  const filename = path.resolve(__dirname, relativePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

function setup({ deleted = 1, failActivity = false } = {}) {
  const statements = [];
  const query = async (sql, values = []) => {
    statements.push({ sql, values });
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (/SELECT id, first_name, last_name/.test(sql)) {
      return { rows: [{ id: 19, first_name: 'Sales', last_name: 'Engineer' }] };
    }
    if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
    if (/SELECT id, company_name/.test(sql)) return { rows: [] };
    if (/SELECT c.id, c.created_by_user_id/.test(sql)) return { rows: [{ id: 51, account_owner_user_id: 19 }] };
    if (/UPDATE customers/.test(sql)) return { rows: [{ id: 51, company_name: values[0] }] };
    if (/DELETE FROM customer_contacts/.test(sql)) return { rowCount: deleted };
    if (/AS contacts FROM customers/.test(sql)) return { rows: [{ contacts: [] }] };
    if (/INSERT INTO lead_activities/.test(sql)) {
      if (failActivity) throw new Error('Activity write failed');
      return { rowCount: 1 };
    }
    if (/INSERT INTO customers/.test(sql)) return { rows: [{ id: 51, company_name: values[0] }] };
    throw new Error(`Unexpected quick customer query: ${sql}`);
  };
  mock('../config/db_connection.js', { query, connect: async () => ({ query, release() {} }) });
  mock('../controller/leads.js', { logLeadActivity: async () => null });
  const controllerPath = path.resolve(__dirname, '../controller/customers.js');
  delete require.cache[controllerPath];
  return { controller: require(controllerPath), statements };
}

const fullCustomer = {
  company_name: 'New Lead Customer',
  contact_person_name: 'Primary Contact',
  contact_person_email: 'contact@example.com',
  contact_person_phone: '9876543210',
  billing_address: 'Plot 12, Industrial Estate',
  country: 'India',
  state: 'Maharashtra',
  district: 'Pune',
  city: 'Pune',
  pincode: '411001',
  segment: 'Industry',
  region: 'Pune',
  remarks: 'Created while adding a lead',
  account_owner_user_id: 19,
};

test('lead-workflow customer creation saves the complete current customer form and selected owner', async () => {
  const app = setup();
  await app.controller.quickCreateCustomer(fullCustomer, { id: 3, name: 'Sales Head', role: 'sales_head' });
  const insert = app.statements.find(({ sql }) => /INSERT INTO customers/.test(sql));
  assert.ok(insert);
  assert.equal(insert.values[2], 'Pune');
  assert.equal(insert.values[6], 'Industry');
  assert.equal(insert.values[12], 'Plot 12, Industrial Estate');
  assert.equal(insert.values[14], 'Maharashtra');
  assert.equal(insert.values[23], 'Pune');
  assert.equal(insert.values[24], '411001');
  assert.equal(insert.values[31], 'Created while adding a lead');
  assert.equal(insert.values[32], 'Pune');
  assert.equal(insert.values[35], 19);
  assert.equal(insert.values[36], 'Sales Engineer');
});

test('a Sales Engineer creating a customer from a lead is assigned as its owner', async () => {
  const app = setup();
  await app.controller.quickCreateCustomer(
    { ...fullCustomer, account_owner_user_id: null },
    { id: 27, name: 'Current Sales Engineer', role: 'sales_engineer' },
  );
  const insert = app.statements.find(({ sql }) => /INSERT INTO customers/.test(sql));
  assert.equal(insert.values[35], 27);
  assert.equal(insert.values[36], 'Current Sales Engineer');
});

test('adding a contact validates required fields before writing to a company', async () => {
  const { controller, statements } = setup();
  const user = { id: 27, role: 'sales_engineer' };
  const contact = { name: 'Buyer', phone: '9876543210', email: 'buyer@example.com' };
  for (const invalid of [{ name: ' ' }, { email: 'invalid' }, { phone: '123' }]) {
    await assert.rejects(controller.addCustomerContact(51, { ...contact, ...invalid }, user), { statusCode: 400 });
  }
  assert.equal(statements.length, 0);
});

test('customer edits delete only selected contacts for the authorized company', async () => {
  const user = { id: 19, role: 'sales_engineer', permissions: { 'leads.assign': { scope: 'SELF' } } };
  const payload = { ...fullCustomer, delete_contact_ids: [8] };
  const app = setup();
  await assert.rejects(app.controller.updateCustomer(51, payload, { ...user, id: 20 }), { statusCode: 403 });
  await assert.rejects(app.controller.updateCustomer(51, payload, { ...user, permissions: {} }), { statusCode: 403 });
  assert.ok(!app.statements.some(({ sql }) => /DELETE FROM/.test(sql)));
  const saved = await app.controller.updateCustomer(51, payload, user);
  assert.deepEqual(saved.contacts, []);
  const deletion = app.statements.find(({ sql }) => /DELETE FROM customer_contacts/.test(sql));
  assert.match(deletion.sql, /WHERE customer_id = \$1 AND id = ANY/);
  assert.deepEqual(deletion.values, [51, [8]]);
  assert.equal(app.statements.at(-1).sql, 'COMMIT');
  const stale = setup({ deleted: 0 });
  await assert.rejects(stale.controller.updateCustomer(51, payload, user), { statusCode: 409 });
  assert.equal(stale.statements.at(-1).sql, 'ROLLBACK');
});

test('customer creation logs exactly once before commit and rolls back on log failure', async () => {
  const actor = { id: 3, name: 'Sales Head', role: 'sales_head' };
  for (const method of ['createCustomer', 'quickCreateCustomer']) {
    const { controller, statements } = setup();
    await controller[method](fullCustomer, actor);
    const entries = statements.filter(({ sql }) => /INSERT INTO lead_activities/.test(sql));
    assert.equal(entries.length, 1);
    assert.equal(entries[0], statements.at(-2));
    assert.equal(statements.at(-1).sql, 'COMMIT');
    assert.match(entries[0].sql, /customer_created/);
    assert.deepEqual(entries[0].values.slice(0, 4), [null, 'Customer created: New Lead Customer', 3, actor.name]);
    assert.deepEqual(JSON.parse(entries[0].values[4]), { customer_id: 51, company_name: fullCustomer.company_name });
  }
  const failed = setup({ failActivity: true });
  await assert.rejects(failed.controller.createCustomer(fullCustomer, actor), /Activity write failed/);
  assert.equal(failed.statements.at(-1).sql, 'ROLLBACK');
});
