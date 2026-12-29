const test = require('node:test');
const assert = require('node:assert/strict');

function stub(modulePath, exports) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const request = { id: 1, lead_id: 4, po_closure_sheet_id: 7, status: 'po_submitted_to_estimation', assigned_engineer_name: 'Assigned Engineer' };
const writes = [];
stub('../config/db_connection', {
  query: async () => ({ rows: [request] }),
  connect: async () => ({
    async query(sql, args) {
      if (/UPDATE po_closure_sheets/.test(sql)) {
        const estimation_data = JSON.parse(args[1]);
        writes.push(estimation_data);
        return { rows: [{ estimation_data, sales_data: JSON.parse(args[0]) }] };
      }
      return { rows: [] };
    },
    release() {},
  }),
});
stub('../controller/leads', { logLeadActivity: async () => {} });
stub('../services/notificationService', { notifyRole: async () => {} });
const { savePoEstimation } = require('../services/estimationService');
const head = { id: 10, role: 'estimation_head', name: 'Estimation Head' };
const send = (estimator_name, user = head) => savePoEstimation(1, {
  workflow_action: 'request_approval', estimation_data: { estimator_name },
}, user);

test('frontsheet approval requires an explicit name, even with an assigned engineer', async () => {
  for (const value of [undefined, null, '', '   ', {}, 'A'.repeat(256)]) {
    await assert.rejects(send(value), { statusCode: 400 });
  }
  await assert.rejects(send('Engineer', { role: 'estimation_engineer' }), { statusCode: 403 });
  assert.equal(writes.length, 0);
  const sent = await send('  Typed Engineer  ');
  assert.equal(sent.estimation_data.estimator_name, 'Typed Engineer');
  assert.equal(sent.estimation_data.hod_approval, head.name);
  assert.equal(request.assigned_engineer_name, 'Assigned Engineer');
  request.po_estimation_data = sent.estimation_data;
  const finalized = await savePoEstimation(1, { workflow_action: 'finalize', estimation_data: {} }, head);
  assert.equal(finalized.estimation_data.estimator_name, 'Typed Engineer');
});

test('sales transportation clears customer charges and retains Vivid and legacy amounts', async () => {
  const save = sales_data => savePoEstimation(1, { sales_data, estimation_data: {} }, head);
  const customer = await save({ transportation_scope: 'Customer Scope', transportation: '1234.56' });
  assert.equal(customer.sales_data.transportation, '');
  const vivid = { transportation_scope: 'Vivid Scope', transportation: '1234.56' };
  assert.deepEqual((await save(vivid)).sales_data, vivid);
  assert.equal((await save({ transportation: '150' })).sales_data.transportation, '150');
  await assert.rejects(save({ ...vivid, transportation: '-5' }), { statusCode: 400 });
});

test('commissioning support clears stale charges only for No', async () => {
  for (const commissioning_support of ['Yes', 'No']) {
    const sales_data = { commissioning_support, commissioning_support_rs: '456.78' };
    const sheet = await savePoEstimation(1, { sales_data, estimation_data: {} }, head);
    assert.equal(sheet.sales_data.commissioning_support_rs, commissioning_support === 'No' ? '' : '456.78');
  }
});
