const assert = require('node:assert/strict');
const test = require('node:test');
const ExcelJS = require('exceljs');

const {
  createWorkbook,
  excelValue,
  parseArguments,
} = require('../scripts/export-customers-to-excel');

test('customer export arguments provide a dated default and support an explicit output', () => {
  const now = new Date('2026-12-17T10:00:00.000Z');
  assert.match(parseArguments([], now).output, /Vivid-Customers-2026-12-17\.xlsx$/);
  assert.equal(parseArguments(['--output=/tmp/all-customers.xlsx', '--force'], now).output, '/tmp/all-customers.xlsx');
  assert.equal(parseArguments(['--output=/tmp/all-customers.xlsx', '--force'], now).force, true);
  assert.throws(() => parseArguments(['--output=/tmp/customers.csv'], now), /must end with \.xlsx/);
});

test('customer workbook includes every supplied column and preserves JSON as text', async () => {
  const columns = ['id', 'company_name', 'raw_data', 'created_at'];
  const createdAt = new Date('2026-12-17T08:30:00.000Z');
  const workbook = createWorkbook(columns, [{
    id: 42,
    company_name: 'Acme Industries',
    raw_data: { imported: true, tags: ['priority'] },
    created_at: createdAt,
  }]);
  const bytes = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes);
  const worksheet = loaded.getWorksheet('Customers');

  assert.deepEqual(worksheet.getRow(1).values.slice(1), columns);
  assert.equal(worksheet.getCell('A2').value, 42);
  assert.equal(worksheet.getCell('B2').value, 'Acme Industries');
  assert.equal(worksheet.getCell('C2').value, '{"imported":true,"tags":["priority"]}');
  assert.equal(new Date(worksheet.getCell('D2').value).toISOString(), createdAt.toISOString());
});

test('Excel value conversion handles nulls, arrays, and binary values', () => {
  assert.equal(excelValue(null), '');
  assert.equal(excelValue([1, 2]), '[1,2]');
  assert.equal(excelValue(Buffer.from('Vivid')), 'Vml2aWQ=');
});
