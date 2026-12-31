const access = require('../services/accessControlService');
const pool = require('../config/db_connection');
const ExcelJS = require('exceljs');
const { notifyRole, notifyUserId } = require('../services/notificationService');

const TASK_COLUMNS = `
  id,
  customer_id,
  client_name,
  company_name,
  contact_number,
  location,
  reason_for_visit,
  meeting_at,
  all_day,
  review,
  remark,
  next_activity,
  completion_latitude,
  completion_longitude,
  completion_accuracy_m,
  completed_at,
  priority,
  sort_order,
  status,
  created_by_user_id,
  created_by_name,
  assigned_to_user_id,
  assigned_to_name,
  assigned_by_user_id,
  assigned_by_name,
  assigned_at,
  created_at,
  updated_at
`;

const TASK_STATUSES = new Set(['todo', 'in_progress', 'completed', 'cancelled']);
const TASK_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const TASK_MANAGER_ROLES = new Set(['admin', 'sales_head', 'presales']);

function httpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requiredText(value, field, maxLength) {
  if (typeof value !== 'string' || !value.trim()) throw httpError(`${field} is required.`);
  const result = value.trim();
  if (result.length > maxLength) throw httpError(`${field} is too long.`);
  return result;
}

function optionalText(value, field, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw httpError(`${field} must be text.`);
  const result = value.trim();
  if (result.length > maxLength) throw httpError(`${field} is too long.`);
  return result || null;
}

function customerId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError('Choose a valid customer.');
  return id;
}

function taskPriority(value, fallback = 'normal') {
  const priority = value || fallback;
  if (!TASK_PRIORITIES.has(priority)) throw httpError('Task priority is invalid.');
  return priority;
}

function taskOrder(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const order = Number(value);
  if (!Number.isSafeInteger(order) || order < 0 || order > 9999) throw httpError('Visit order must be between 0 and 9999.');
  return order;
}

function futureTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) throw httpError('Meeting date and time is required.');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw httpError('Meeting date and time is invalid.');
  if (date <= new Date()) throw httpError('Meeting date and time must be in the future.');
  return date.toISOString();
}

function completionLocation(data = {}) {
  const latitude = Number(data.latitude);
  const longitude = Number(data.longitude);
  const accuracy = Number(data.accuracy_m);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) throw httpError('A valid completion latitude is required.');
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw httpError('A valid completion longitude is required.');
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100) throw httpError('GPS accuracy must be within 100 metres. Move outdoors, enable precise location, and try again.');
  return { latitude, longitude, accuracy };
}

function taskNotification(task, title, body, category = 'task') {
  return { title, body, category, link_type: 'task', link_id: task.id, metadata: { task_id: task.id } };
}

async function canonicalCustomer(id) {
  const result = await pool.query(
    `SELECT id, company_name, contact_person_name, contact_person_phone
     FROM customers
     WHERE id = $1`,
    [id],
  );
  if (!result.rows[0]) throw httpError('Customer not found.', 404);
  if (!result.rows[0].contact_person_name) throw httpError('The selected customer does not have a client contact.');
  return result.rows[0];
}

async function canonicalAssignee(value, user) {
  return access.target(user, 'tasks.assign', value, pool);
}

function isTaskOwner(task, user) {
  return String(task?.assigned_to_user_id || task?.created_by_user_id || '') === String(user?.id || '');
}

function roleOf(user) {
  return String(user?.role || '').trim().toLowerCase();
}

function canEditTask(task, user) {
  return TASK_MANAGER_ROLES.has(roleOf(user)) || isTaskOwner(task, user);
}

function canManageTaskSchedule(task, user) {
  return TASK_MANAGER_ROLES.has(roleOf(user)) || isTaskOwner(task, user);
}

async function retrieveTasks(user) {
  const result = await pool.query(
    `SELECT ${TASK_COLUMNS},
       NOT (${access.taskFilter(user, 'task', '$1', { forWrite: true })}) AS view_only
     FROM visit_tasks task
     WHERE $1::bigint IS NOT NULL AND ${access.taskFilter(user, 'task', '$1')}
     ORDER BY
       CASE status WHEN 'todo' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'completed' THEN 3 ELSE 4 END,
       sort_order ASC,
       meeting_at ASC,
       id ASC`,
    [user.id],
  );
  return result.rows;
}

async function retrieveTask(id, user) {
  const result = await pool.query(`SELECT ${TASK_COLUMNS},
    NOT (${access.taskFilter(user, 'visit_tasks', '$2', { forWrite: true })}) AS view_only FROM visit_tasks WHERE id = $1 AND $2::bigint IS NOT NULL AND ${access.taskFilter(user, 'visit_tasks', '$2')}`, [id, user.id]);
  return result.rows[0] || null;
}

function exportDateParts(value, allDay = false) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return { date: '', day: '', time: allDay ? 'All day' : '' };
  return {
    date: new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date).replaceAll('/', '-'),
    day: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long' }).format(date),
    time: allDay ? 'All day' : new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).format(date),
  };
}

async function exportTaskDetails(taskIds, user) {
  const accessibleTasks = await retrieveTasks(user);
  const requestedIds = new Set((Array.isArray(taskIds) ? taskIds : [])
    .map((id) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .map(String));
  const tasks = requestedIds.size
    ? accessibleTasks.filter((task) => requestedIds.has(String(task.id)))
    : accessibleTasks;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Vivid CRM';
  workbook.created = new Date();
  const worksheet = workbook.addWorksheet('Tasks', {
    views: [{ state: 'frozen', ySplit: 1 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  worksheet.columns = [
    { header: 'Visit Order', key: 'sort_order', width: 12 },
    { header: 'Date', key: 'date', width: 14 },
    { header: 'Day', key: 'day', width: 13 },
    { header: 'Time', key: 'time', width: 13 },
    { header: 'Sales Engineer', key: 'engineer', width: 24 },
    { header: 'Client Name', key: 'client', width: 24 },
    { header: 'Company', key: 'company', width: 28 },
    { header: 'Contact Number', key: 'contact', width: 17 },
    { header: 'Location', key: 'location', width: 28 },
    { header: 'Reason for Visit', key: 'reason', width: 36 },
    { header: 'Priority', key: 'priority', width: 12 },
    { header: 'Status', key: 'status', width: 15 },
    { header: 'Review', key: 'review', width: 36 },
    { header: 'Remark', key: 'remark', width: 36 },
    { header: 'Next Activity', key: 'next_activity', width: 36 },
    { header: 'Completed On', key: 'completed_at', width: 20 },
    { header: 'Completion GPS', key: 'gps', width: 24 },
  ];
  const statusLabels = { todo: 'To do', in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled' };
  tasks.forEach((task) => {
    const schedule = exportDateParts(task.meeting_at, task.all_day);
    worksheet.addRow({
      sort_order: Number(task.sort_order || 0),
      ...schedule,
      engineer: task.assigned_to_name || task.created_by_name || 'Unassigned',
      client: task.client_name || '',
      company: task.company_name || '',
      contact: task.contact_number || '',
      location: task.location || '',
      reason: task.reason_for_visit || '',
      priority: String(task.priority || 'normal').replace(/^./, (letter) => letter.toUpperCase()),
      status: statusLabels[task.status] || task.status || '',
      review: task.review || '',
      remark: task.remark || '',
      next_activity: task.next_activity || '',
      completed_at: task.completed_at ? `${exportDateParts(task.completed_at).date} ${exportDateParts(task.completed_at).time}` : '',
      gps: task.completion_latitude !== null && task.completion_latitude !== undefined && task.completion_longitude !== null && task.completion_longitude !== undefined
        ? `${task.completion_latitude}, ${task.completion_longitude}`
        : '',
    });
  });
  const header = worksheet.getRow(1);
  header.height = 30;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF16385C' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    row.alignment = { vertical: 'top', wrapText: true };
    if (rowNumber % 2 === 0) row.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F8FC' } }; });
  });
  worksheet.autoFilter = { from: 'A1', to: 'Q1' };
  const bytes = await workbook.xlsx.writeBuffer();
  const fileDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  return { buffer: Buffer.from(bytes), filename: `Vivid-Tasks-${fileDate}.xlsx` };
}

async function createTask(data, user) {
  const assignee = await canonicalAssignee(data.assigned_to_user_id, user);
  const selectedCustomer = await canonicalCustomer(customerId(data.customer_id));
  const location = requiredText(data.location, 'Location', 500);
  const reason = requiredText(data.reason_for_visit, 'Reason for visit', 5000);
  const meetingAt = futureTimestamp(data.meeting_at);
  const orderResult = await pool.query(
    'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM visit_tasks WHERE COALESCE(assigned_to_user_id, created_by_user_id) = $1',
    [assignee.id],
  );
  const sortOrder = Number(orderResult.rows[0]?.next_order) || 1;
  const result = await pool.query(
    `INSERT INTO visit_tasks (
       customer_id, client_name, company_name, contact_number, location,
       reason_for_visit, meeting_at, all_day, priority, sort_order, status, created_by_user_id, created_by_name,
       assigned_to_user_id, assigned_to_name, assigned_by_user_id, assigned_by_name, assigned_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'todo', $11, $12, $13, $14, $15, $16, CURRENT_TIMESTAMP)
     RETURNING ${TASK_COLUMNS}`,
    [selectedCustomer.id, selectedCustomer.contact_person_name, selectedCustomer.company_name,
      selectedCustomer.contact_person_phone || null, location, reason, meetingAt,
      data.all_day === true, taskPriority(data.priority), sortOrder, user.id, user.name,
      assignee.id, assignee.name, user.id, user.name],
  );
  const saved = result.rows[0];
  if (String(assignee.id) !== String(user.id)) {
    await notifyUserId(assignee.id, taskNotification(saved, 'New visit task assigned', `${user.name || 'Sales Head'} assigned you a visit with ${saved.company_name}.`));
  }
  return (await retrieveTask(saved.id, user)) || { id: saved.id, out_of_scope: true };
}

async function updateTask(id, data, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!canEditTask(existing, user)) throw httpError('You can edit only tasks assigned to you.', 403);
  const selectedCustomer = await canonicalCustomer(customerId(data.customer_id));
  const currentOwner = existing.assigned_to_user_id || existing.created_by_user_id;
  const assignmentChanged = data.assigned_to_user_id != null && String(data.assigned_to_user_id) !== String(currentOwner);
  const assignee = assignmentChanged
    ? await canonicalAssignee(data.assigned_to_user_id, user)
    : { id: currentOwner, name: existing.assigned_to_name || existing.created_by_name };
  const status = data.status || existing.status;
  if (!TASK_STATUSES.has(status)) throw httpError('Task status is invalid.');
  const result = await pool.query(
    `WITH saved AS (UPDATE visit_tasks
     SET customer_id = $1,
         client_name = $2,
         company_name = $3,
         contact_number = $4,
         location = $5,
         reason_for_visit = $6,
         meeting_at = $7,
         all_day = $8,
         status = $9,
         priority = $10,
         sort_order = $11,
         assigned_to_user_id = $12,
         assigned_to_name = $13,
         assigned_by_user_id = $14,
         assigned_by_name = $15,
         assigned_at = $16,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $17 AND COALESCE(assigned_to_user_id,created_by_user_id)=$18
       AND ${access.taskFilter(user, 'visit_tasks', '$19', { forWrite: true })}
     RETURNING ${TASK_COLUMNS}),
     logged AS (INSERT INTO access_audit(actor_id,entity,entity_key,previous_value,new_value)
       SELECT $19::bigint,'task_assignment',id::text,to_jsonb($18::bigint),to_jsonb(assigned_to_user_id)
       FROM saved WHERE assigned_to_user_id<>$18)
     SELECT * FROM saved`,
    [selectedCustomer.id, selectedCustomer.contact_person_name, selectedCustomer.company_name,
      selectedCustomer.contact_person_phone || null,
      requiredText(data.location, 'Location', 500),
      requiredText(data.reason_for_visit, 'Reason for visit', 5000),
      futureTimestamp(data.meeting_at), data.all_day === true, status, taskPriority(data.priority, existing.priority),
      taskOrder(data.sort_order, existing.sort_order), assignee.id, assignee.name,
      assignmentChanged ? user.id : (existing.assigned_by_user_id || existing.created_by_user_id),
      assignmentChanged ? user.name : (existing.assigned_by_name || existing.created_by_name),
      assignmentChanged ? new Date().toISOString() : (existing.assigned_at || existing.created_at || new Date().toISOString()), id, currentOwner, user.id],
  );
  const saved = result.rows[0];
  if (!saved) throw httpError('Task changed. Refresh and retry.', 409);
  if (assignmentChanged) {
    await notifyUserId(assignee.id, taskNotification(saved, 'Visit task assigned to you', `${user.name || 'Sales Head'} assigned you a visit with ${saved.company_name}.`));
  }
  return (await retrieveTask(saved.id, user)) || { id: saved.id, out_of_scope: true };
}

async function updateTaskStatus(id, status, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!canManageTaskSchedule(existing, user)) throw httpError('You can only update tasks you created.', 403);
  if (TASK_MANAGER_ROLES.has(roleOf(user)) && !isTaskOwner(existing, user) && status !== 'cancelled') {
    throw httpError('Managers may only cancel another engineer’s task.', 403);
  }
  if (!TASK_STATUSES.has(status)) throw httpError('Task status is invalid.');
  const result = await pool.query(
    `UPDATE visit_tasks SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND COALESCE(assigned_to_user_id,created_by_user_id)=$3 RETURNING ${TASK_COLUMNS}`,
    [status, id, existing.assigned_to_user_id || existing.created_by_user_id],
  );
  return result.rows[0];
}

async function updateTaskReview(id, data, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!canEditTask(existing, user)) throw httpError('Managers cannot edit another engineer’s task details.', 403);
  if (data.status === 'completed' && existing.status !== 'completed') throw httpError('Complete a visit using GPS location capture.', 400);
  const status = data.status || existing.status;
  if (!TASK_STATUSES.has(status)) throw httpError('Task status is invalid.');
  const result = await pool.query(
    `UPDATE visit_tasks
     SET review = $1,
         remark = $2,
         next_activity = $3,
         status = $4,
         priority = $5,
         sort_order = $6,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $7 AND COALESCE(assigned_to_user_id,created_by_user_id)=$8
     RETURNING ${TASK_COLUMNS}`,
    [optionalText(data.review, 'Review', 5000), optionalText(data.remark, 'Remark', 5000),
      optionalText(data.next_activity, 'Next activity', 5000), status,
      taskPriority(data.priority, existing.priority), taskOrder(data.sort_order, existing.sort_order), id, existing.assigned_to_user_id || existing.created_by_user_id],
  );
  return result.rows[0];
}

async function rescheduleTask(id, data, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!canManageTaskSchedule(existing, user)) {
    throw httpError('Only the assigned Sales Engineer or a Sales Manager can reschedule this task.', 403);
  }
  if (existing.status === 'cancelled') throw httpError('A cancelled task cannot be rescheduled.', 409);
  const meetingAt = futureTimestamp(data?.meeting_at);
  const allDay = data?.all_day === true;
  const result = await pool.query(
    `UPDATE visit_tasks
     SET meeting_at = $1,
         all_day = $2,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $3 AND COALESCE(assigned_to_user_id,created_by_user_id)=$4 AND status <> 'cancelled'
     RETURNING ${TASK_COLUMNS}`,
    [meetingAt, allDay, id, existing.assigned_to_user_id || existing.created_by_user_id],
  );
  if (!result.rows[0]) throw httpError('This task was cancelled before it could be rescheduled.', 409);
  const saved = result.rows[0];
  if (!isTaskOwner(existing, user)) {
    await notifyUserId(existing.assigned_to_user_id || existing.created_by_user_id, taskNotification(saved, 'Visit rescheduled', `${user.name || 'Sales manager'} rescheduled your visit with ${saved.company_name}.`));
  }
  return saved;
}

async function completeTask(id, data, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!isTaskOwner(existing, user)) throw httpError('Only the assigned Sales Engineer can complete this task.', 403);
  if (existing.status === 'cancelled') throw httpError('A cancelled task cannot be completed.', 409);
  const location = completionLocation(data);
  const result = await pool.query(
    `UPDATE visit_tasks
     SET status = 'completed',
         completion_latitude = $1,
         completion_longitude = $2,
         completion_accuracy_m = $3,
         completed_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $4 AND COALESCE(assigned_to_user_id,created_by_user_id)=$5 AND status <> 'cancelled'
     RETURNING ${TASK_COLUMNS}`,
    [location.latitude, location.longitude, location.accuracy, id, existing.assigned_to_user_id || existing.created_by_user_id],
  );
  if (!result.rows[0]) throw httpError('This task was cancelled before it could be completed.', 409);
  const saved = result.rows[0];
  const notice = taskNotification(saved, 'Sales visit completed', `${user.name || saved.assigned_to_name || saved.created_by_name} completed ${saved.company_name}. GPS location was captured.`);
  await Promise.all([notifyRole('sales_head', notice), notifyRole('admin', notice)]);
  return saved;
}

async function deleteTask(id, user) {
  const existing = await retrieveTask(id, user);
  if (!existing || existing.view_only) return null;
  if (!isTaskOwner(existing, user)) throw httpError('Managers cannot delete another engineer’s task. Cancel it instead.', 403);
  const result = await pool.query('DELETE FROM visit_tasks WHERE id = $1 AND COALESCE(assigned_to_user_id,created_by_user_id)=$2 RETURNING id', [id, user.id]);
  return result.rows[0] || null;
}

module.exports = { retrieveTask, retrieveTasks, exportTaskDetails, createTask, updateTask, updateTaskStatus, updateTaskReview, rescheduleTask, completeTask, deleteTask };
