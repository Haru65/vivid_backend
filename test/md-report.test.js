const test = require('node:test');
const assert = require('node:assert/strict');
const { report } = require('../services/mdReport');
const query = { startDate: '2026-04-01', endDate: '2026-04-30' };
const updated = new Date('2026-04-21T16:10:00Z');
const base = {
  updated,
  people: [{ id: '2', team: '2', name: 'Head', active: true }],
  rules: {},
  targets: [],
  reasons: ['Price'],
  sheets: [],
};
const lead = {
  id: 1,
  status: 'New',
  owner: '2',
  enquiry: '2026-04-01',
  quote: '9500000.01',
  entered: updated,
};
test('fiscal boundary, period and current state remain independent', () => {
  const data = {
    ...base,
    leads: [
      lead,
      { ...lead, id: 2, confirmed: new Date('2026-03-31T19:00Z'), status: 'Proposal Accepted' },
      { ...lead, id: 3, status: 'Lost', reason: 'Legacy' },
      { ...lead, id: 4, status: 'Dropped' },
      { ...lead, id: 5, po: 'AB' },
    ],
  };
  const get = (section) => report(data, query, section);
  assert.equal(get('summary').open, 950000001);
  assert.equal(get('summary').target, null);
  assert.equal(get('summary').rate, 50);
  assert.deepEqual(
    get('outcome_summary').map((r) => r.count),
    [1, 1, 1],
  );
  assert.deepEqual(
    get('loss_analysis').map((r) => r.key),
    ['Legacy', 'Price'],
  );
  const fy = get('monthly_orders_target');
  assert.equal(fy[0].key, '2026-04');
  assert.equal(fy[11].key, '2027-03');
  assert.equal(fy[0].value, 950000001);
  assert.equal(fy[0].target, null);
  assert.equal(report(data, { startDate: '2025-01-01', endDate: '2025-01-31' }, 'summary').open, 950000001);
});
test('line allocations preserve paise, historical customer classification and missing data', () => {
  const data = {
    ...base,
    leads: [
      {
        ...lead,
        status: 'Won',
        customer_id: 2,
        items: [
          { description: 'A', amount: 1 },
          { description: 'B', amount: 2 },
        ],
      },
      { ...lead, id: 2, status: 'Won', customer_id: 2, entered: new Date('2025-03-02') },
      { ...lead, id: 3, status: 'Lost', entered: null },
    ],
  };
  const sales = report(data, query, 'sales_distribution');
  assert.equal(
    sales.product.reduce((n, r) => n + r.value, 0),
    950000001,
  );
  assert.equal(sales.repeat, 100);
  assert.equal(report(data, query, 'summary').incomplete, 1);
  assert.equal(report(data, query, 'summary').margin, null);
});
test('overdue is a subset and current approvals do not depend on reporting period', () => {
  const data = {
    ...base,
    leads: [{ ...lead, estimator: '4', assigned: updated, estimation: 'assigned', due: '2026-04-19' }],
    sheets: [
      {
        sheet: 2,
        lead_id: 1,
        state: 'submitted_to_head',
        decision: 'pending',
        since: new Date('2025-02-03'),
      },
    ],
  };
  const totals = report(data, query, 'estimation_performance').totals;
  assert.equal(totals.assigned, 1);
  assert.equal(totals.overdue, 1);
  assert.equal(totals.pending, 1);
  assert.equal(report(data, query, 'approvals').count, 1);
});

test('Masters preserves Admin executive widgets, upgrades old selections once and excludes other roles', () => {
  const {storedMasterSettings, normalizeMasterSettings} = require('../controller/settings');
  const old = {dashboard_widgets:{admin:['monthly_trend']}};
  const upgraded = storedMasterSettings(old).dashboard_widgets.admin;
  assert.equal(upgraded.length, 8);
  assert.ok(upgraded.includes('monthly_trend'));
  assert.ok(!upgraded.includes('md_outcome_summary'));
  assert.deepEqual(storedMasterSettings({...old,admin_widget_version:1}).dashboard_widgets.admin,['monthly_trend']);
  const selected = ['md_live_deals','md_outcome_summary','md_unknown','md_live_deals','executive_metrics'];
  const saved = normalizeMasterSettings({dashboard_widgets:{admin:selected,sales_head:selected}}).dashboard_widgets;
  assert.deepEqual(saved.admin,['md_live_deals','md_outcome_summary','executive_metrics']);
  assert.deepEqual(saved.sales_head,['executive_metrics']);
});
