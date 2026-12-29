const test = require('node:test');
const assert = require('node:assert/strict');

const sheet = { id: 7, sales_data: { po_number: 'PO-7' }, estimation_data: { estimator_name: 'Engineer' } };
const request = { id: 1, sales_owner_id: 4, po_closure_sheet_id: sheet.id, po_estimation_data: sheet.estimation_data };
const filename = require.resolve('../config/db_connection');
require.cache[filename] = { id: filename, filename, loaded: true, exports: {
  query: async sql => ({ rows: [/SELECT \* FROM po_closure_sheets/.test(sql) ? sheet : request] }),
} };
const { getVisibleRequest, getPoSheet, generatePoSheetPdf, savePoEstimation } = require('../services/estimationService');

test('Sales Head sees full frontsheet and PDF without estimation write access', async () => {
  const head = { id: 3, role: 'sales_head', permissions: { 'leads.read': { scope: 'ALL' } } };
  const sales = { id: 4, role: 'sales_engineer', permissions: { 'leads.read': { scope: 'SELF' } } };
  assert.deepEqual((await getVisibleRequest(1, head)).po_estimation_data, sheet.estimation_data);
  assert.deepEqual((await getPoSheet(1, head)).estimation_data, sheet.estimation_data);
  assert.equal((await generatePoSheetPdf(1, head)).filename, 'Front-Sheet-PO-7.pdf');
  await assert.rejects(savePoEstimation(1, {}, head), { statusCode: 403 });
  assert.equal((await getPoSheet(1, sales)).estimation_data, null);
  await assert.rejects(generatePoSheetPdf(1, sales), { statusCode: 403 });
  request.can_view_frontsheet = false;
  await assert.rejects(getPoSheet(1, head), { statusCode: 403 });
});
