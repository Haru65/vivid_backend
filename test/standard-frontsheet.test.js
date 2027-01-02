const test = require('node:test');
const assert = require('node:assert/strict');
const { standardSales, standardEstimation } = require('../services/standardFrontsheet');
const request = { project_name: 'Linked project', quotation_ex_gst: 100000, quotation_total: 118000 };
const data = { po_number: '123', po_date: '2026-12-01', project_name: 'Changed', basic_value: 999 };

test('frontsheet uses CRM values, validates dropdowns and rejects invalid allocations', () => {
  const sales = standardSales({ ...data, advance_percent: 15, dispatch_percent: 85, balance_percent: 50 }, request);
  assert.equal(sales.project_name, request.project_name);
  assert.equal(sales.basic_value, 100000);
  assert.equal(sales.balance_percent, 0);
  assert.equal(sales.advance_amount, 15000);
  for (const input of [{ advance_percent: 70, dispatch_percent: 31 }, { po_date: '2026-02-30' },
    { balance_terms: 'invalid' }, { pbg_percent: -1 }, { transportation: -10 }]) {
    assert.throws(() => standardSales({ ...data, ...input }, request), { statusCode: 400 });
  }
  assert.throws(() => standardEstimation({ overhead_percent: 105 }, sales), { statusCode: 400 });
  assert.throws(() => standardEstimation({ finance_type: 'invalid' }, sales), { statusCode: 400 });
});
