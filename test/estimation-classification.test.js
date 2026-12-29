const test = require('node:test');
const assert = require('node:assert/strict');

const statements = [];
let failHistory = false;
const client = {
  async query(sql, args) {
    statements.push({ sql, args });
    if (sql.includes('INSERT INTO lead_activities')) return { rows: failHistory ? [] : [{ id: 10 }] };
    return { rowCount: 1, rows: [] };
  },
  release() {},
};
const filename = require.resolve('../config/db_connection');
require.cache[filename] = { id: filename, filename, loaded: true, exports: {
  query: async () => ({ rows: [{ id: 2, lead_id: 3, enquiry_state: 'Purchase', sales_approval_status: 'Vivid Approved' }] }),
  connect: async () => client,
} };
const { updateEnquiryState } = require('../services/estimationService');
const change = (note, role = 'estimation_head') => updateEnquiryState(2,
  { enquiry_state: 'Tender', note }, { role, id: 5, name: 'Head' });

test('only Estimation Head may change classification with a note', async () => {
  for (const role of ['admin', 'sales_head', 'sales_engineer', 'estimation_engineer', 'estimation_manager', 'presales', 'salesperson']) {
    await assert.rejects(change('reason', role), { statusCode: 403 });
  }
  for (const note of [undefined, '  ', {}, 'A'.repeat(1001)]) {
    await assert.rejects(change(note), { statusCode: 400 });
  }
  assert.equal(statements.length, 0);
  await change('  Client confirmed tender  ');
  const activity = statements.find(s => s.sql.includes('INSERT INTO lead_activities'));
  assert.match(activity.args[2], /Purchase to Tender\. Note: Client confirmed tender$/);
  assert.equal(activity.args[3], 5);
  assert.equal(statements.at(-1).sql, 'COMMIT');
  failHistory = true;
  await assert.rejects(change('Reason'), { statusCode: 500 });
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
});

test('approval changes require their own note and record the actor and both values', async () => {
  failHistory = false;
  statements.length = 0;
  const approve = (data, role = 'estimation_head') => updateEnquiryState(2,
    { sales_approval_status: 'OEM Approved', note: 'Client confirmed OEM', ...data }, { id: 5, role, name: 'Head' });
  await assert.rejects(approve({}, 'estimation_engineer'), { statusCode: 403 });
  await assert.rejects(approve({ note: '  ' }), { statusCode: 400 });
  await assert.rejects(approve({ enquiry_state: 'Budget' }), { statusCode: 400 });
  await assert.rejects(approve({ sales_approval_status: 'Other' }), { statusCode: 400 });
  await assert.rejects(approve({ previous: 'Vivid Not Approved' }), { statusCode: 409 });
  assert.equal(statements.length, 0);
  await approve({ previous: 'Vivid Approved' });
  const update = statements.find(s => s.sql.includes('UPDATE leads SET sales_approval_status'));
  assert.deepEqual(update.args, ['OEM Approved', 3, 'Vivid Approved']);
  const activity = statements.find(s => s.sql.includes('INSERT INTO lead_activities'));
  assert.equal(activity.args[2], 'Approval status changed from Vivid Approved to OEM Approved. Note: Client confirmed OEM');
  assert.equal(activity.args[3], 5);
  assert.equal(statements.at(-1).sql, 'COMMIT');
});
