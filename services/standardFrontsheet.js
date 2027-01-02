const rows = require('./frontsheetRows.json');
const { calculateFrontsheet } = require('./frontsheetMath');

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function validate(data, estimation) {
  for (const row of rows) {
    if ((row.row >= 51) !== estimation) continue;
    for (const field of row.fields) {
      if (!field || field.auto) continue;
      const value = data[field.key];
      if (value == null || value === '') continue;
      if (!['string', 'number'].includes(typeof value)) invalid('Invalid ' + row.label);
      if (field.options && !field.options.includes(value)) invalid('Invalid selection for ' + row.label);
      if (['amount', 'percent'].includes(field.type)) {
        if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(String(value)) || !Number.isFinite(Number(value))
          || (field.type === 'percent' && Number(value) > 100)) invalid('Invalid value for ' + row.label);
      }
    }
  }
}

function standardSales(input, request) {
  const saved = request.po_sales_data || {};
  const sales = { ...input, format_version: 2 };
  sales.document_date = saved.document_date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  sales.client_name = saved.client_name || request.company_name;
  sales.project_name = saved.project_name || request.project_name?.trim() || input.project_name;
  sales.quotation_ref = saved.quotation_ref || request.quotation_number;
  sales.quotation_date = saved.quotation_date || request.quotation_created_at || request.uploaded_quote_at;
  sales.product = saved.product || request.enquiry_product;
  sales.basic_value = saved.basic_value ?? request.quotation_ex_gst;
  if (sales.basic_value == null || sales.basic_value === '' || !Number.isFinite(Number(sales.basic_value)) || Number(sales.basic_value) < 0) {
    invalid('A valid quotation value is required for the frontsheet.');
  }
  if (!String(sales.project_name || '').trim() || !String(sales.po_number || '').trim()) invalid('Enter the project name and PO / LOI number.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sales.po_date) || !Number.isFinite(Date.parse(sales.po_date))
    || new Date(sales.po_date).toISOString().slice(0, 10) !== sales.po_date) invalid('Enter a valid PO / LOI date.');
  validate(sales, false);
  Object.assign(sales, calculateFrontsheet(sales).sales);
  if (sales.balance_percent < 0) invalid('Payment percentages cannot exceed 100% in total.');
  return sales;
}

function standardEstimation(input, sales) {
  validate(input, true);
  return { ...input, ...calculateFrontsheet(sales, input).estimation };
}

module.exports = { standardSales, standardEstimation };
