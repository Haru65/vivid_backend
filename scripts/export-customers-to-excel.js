#!/usr/bin/env node

const fs = require('node:fs/promises');
const path = require('node:path');
const ExcelJS = require('exceljs');
const pool = require('../config/db_connection');

const EXCEL_MAX_DATA_ROWS = 1_048_575;

function usage() {
  return `Usage:
  npm run db:export-customers
  npm run db:export-customers -- --output=/path/to/customers.xlsx
  npm run db:export-customers -- --output=/path/to/customers.xlsx --force

Exports every row and every column from public.customers. If --output is omitted,
the workbook is written to the current directory with a dated filename.`;
}

function localDateStamp(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function parseArguments(argv, now = new Date()) {
  let output;
  let force = false;

  for (const argument of argv) {
    if (argument === '--help' || argument === '-h') return { help: true };
    if (argument === '--force') {
      force = true;
      continue;
    }
    if (argument.startsWith('--output=')) {
      output = argument.slice('--output='.length);
      if (!output) throw new Error('--output cannot be empty.');
      continue;
    }
    throw new Error(`Unknown argument: ${argument}\n\n${usage()}`);
  }

  const filename = output || `Vivid-Customers-${localDateStamp(now)}.xlsx`;
  if (path.extname(filename).toLowerCase() !== '.xlsx') {
    throw new Error('The output filename must end with .xlsx.');
  }
  return { output: path.resolve(filename), force };
}

function excelValue(value) {
  if (value === null || value === undefined) return '';
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'object' && !(value instanceof Date)) return JSON.stringify(value);
  return value;
}

function columnWidth(name, rows) {
  const longest = rows.reduce((length, row) => {
    const value = excelValue(row[name]);
    const text = value instanceof Date ? value.toISOString() : String(value);
    return Math.max(length, text.length);
  }, String(name).length);
  return Math.min(Math.max(longest + 2, 12), 50);
}

function styleWorksheet(worksheet, columns, rows) {
  worksheet.columns = columns.map((name) => ({
    header: name,
    key: name,
    width: columnWidth(name, rows.slice(0, 500)),
  }));

  const header = worksheet.getRow(1);
  header.height = 28;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF16385C' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });

  if (columns.length) {
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: columns.length },
    };
  }
}

function createWorkbook(columns, rows) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Vivid CRM';
  workbook.created = new Date();

  const pageCount = Math.max(1, Math.ceil(rows.length / EXCEL_MAX_DATA_ROWS));
  for (let page = 0; page < pageCount; page += 1) {
    const pageRows = rows.slice(page * EXCEL_MAX_DATA_ROWS, (page + 1) * EXCEL_MAX_DATA_ROWS);
    const worksheet = workbook.addWorksheet(page === 0 ? 'Customers' : `Customers ${page + 1}`, {
      views: [{ state: 'frozen', ySplit: 1 }],
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    styleWorksheet(worksheet, columns, pageRows);
    for (const row of pageRows) {
      worksheet.addRow(Object.fromEntries(columns.map((column) => [column, excelValue(row[column])])));
    }
    worksheet.eachRow((sheetRow, rowNumber) => {
      if (rowNumber === 1) return;
      sheetRow.alignment = { vertical: 'top', wrapText: true };
      sheetRow.eachCell((cell) => {
        if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd hh:mm:ss';
      });
    });
  }
  return workbook;
}

async function exportCustomers(options, db = pool) {
  const result = await db.query('SELECT * FROM public.customers ORDER BY id ASC');
  const columns = result.fields?.map((field) => field.name)
    || Object.keys(result.rows[0] || {});
  const workbook = createWorkbook(columns, result.rows);

  await fs.mkdir(path.dirname(options.output), { recursive: true });
  if (!options.force) {
    try {
      await fs.access(options.output);
      throw new Error(`Output file already exists: ${options.output}\nUse --force to replace it.`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await workbook.xlsx.writeFile(options.output);
  return { output: options.output, customers: result.rows.length, columns: columns.length };
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    const summary = await exportCustomers(options);
    console.log(`Exported ${summary.customers} customers and ${summary.columns} columns to ${summary.output}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) main();

module.exports = {
  createWorkbook,
  excelValue,
  exportCustomers,
  localDateStamp,
  parseArguments,
  usage,
};
