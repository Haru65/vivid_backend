const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const ExcelJS = require('exceljs');

const databasePath = path.resolve(__dirname, '../config/db_connection.js');
const controllerPath = path.resolve(__dirname, '../controller/tasks.js');
const notificationServicePath = path.resolve(__dirname, '../services/notificationService.js');

function loadController() {
  const calls = [];
  const pool = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (/FROM visit_tasks/.test(sql)) return { rows: [{
        id: 11,
        sort_order: 2,
        meeting_at: '2099-06-20T05:30:00.000Z',
        all_day: false,
        assigned_to_name: 'Sales Engineer',
        client_name: 'Client Contact',
        company_name: 'Vivid Client',
        contact_number: '9999999999',
        location: 'Pune',
        reason_for_visit: 'Technical discussion',
        priority: 'high',
        status: 'todo',
        review: null,
        remark: null,
        next_activity: null,
        completion_latitude: null,
        completion_longitude: null,
      }] };
      throw new Error(`Unexpected SQL in task export test: ${sql}`);
    },
  };
  require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: pool, children: [], paths: [] };
  require.cache[notificationServicePath] = { id: notificationServicePath, filename: notificationServicePath, loaded: true, exports: { notifyRole: async () => [], notifyUserId: async () => null }, children: [], paths: [] };
  delete require.cache[controllerPath];
  return { controller: require(controllerPath), calls };
}

test('task export is generated on the backend from user-accessible tasks', async () => {
  const { controller, calls } = loadController();
  const exported = await controller.exportTaskDetails([11], { id: 7, name: 'Sales Engineer', role: 'sales_engineer', permissions: { 'tasks.read': { scope: 'SELF' } } });

  assert.match(exported.filename, /^Vivid-Tasks-\d{4}-\d{2}-\d{2}\.xlsx$/);
  assert.ok(Buffer.isBuffer(exported.buffer));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(exported.buffer);
  const worksheet = workbook.getWorksheet('Tasks');
  assert.equal(worksheet.getCell('F2').value, 'Client Contact');
  assert.equal(worksheet.getCell('G2').value, 'Vivid Client');
  assert.deepEqual(calls[0].values, [7]);
  assert.match(calls[0].sql, /COALESCE.*assigned_to_user_id.*created_by_user_id.* = \$1/);
});

test('task queries use configured permission independently of role and deny missing grants', async () => {
  const { controller, calls } = loadController();
  for (const scope of ['ALL', 'TEAM', 'SELF', 'NONE', undefined]) {
    await controller.retrieveTasks({ id: 2, role: 'sales_head', permissions: { 'tasks.read': { scope } } });
  }
  assert.match(calls[0].sql, /AND TRUE/);
  assert.match(calls[1].sql, /JOIN team_members/);
  assert.match(calls[2].sql, /COALESCE.*assigned_to_user_id.*created_by_user_id.* = \$1/);
  for (const call of calls.slice(3)) assert.match(call.sql, /AND FALSE/);
});
