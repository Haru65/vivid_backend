// Percentages in the CRM use percentage points (10 means 10%).
function calculateFrontsheet(sales, estimation = {}) {
  const number = value => Number(value) || 0;
  const rounded = value => Math.round((value + Number.EPSILON) * 100) / 100;
  const po = number(sales.basic_value);
  const payments = {};
  let allocated = 0;
  for (const name of ['advance', 'drawing', 'dispatch', 'commissioning']) {
    const rate = number(sales[name + '_percent']);
    allocated += rate;
    payments[name + '_amount'] = rounded(po * rate / 100);
  }
  payments.balance_percent = rounded(100 - allocated);
  const total = ['basic_without_margin', 'transportation_charges', 'liaisoning', 'packing_charges',
    'commissioning_support', 'unloading_installation', 'finance_charges']
    .reduce((sum, key) => sum + number(estimation[key]), 0);
  return {
    sales: payments,
    estimation: {
      po_value: po,
      total_expenses: rounded(total),
      overhead_amount: rounded(total * number(estimation.overhead_percent) / 100),
      net_margin_amount: rounded(po * number(estimation.net_margin_percent) / 100),
    },
  };
}

module.exports = { calculateFrontsheet };
