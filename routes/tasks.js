const access = require('../services/accessControlService');
const express = require('express');
const { optionalUser, requireRoles } = require('../middleware/auth');
const { retrieveTask, retrieveTasks, exportTaskDetails, createTask, updateTask, updateTaskStatus, updateTaskReview, rescheduleTask, completeTask, deleteTask } = require('../controller/tasks');

const router = express.Router();
router.use(requireRoles('admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales'));

function handleError(res, message, error) {
  if (!error.statusCode || error.statusCode >= 500) console.error(`${message}:`, error);
  res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : message });
}

router.get('/assignable-users', async (req, res) => {
  res.json(await access.assignable(req.user, 'tasks.assign'));
});

router.post('/', async (req, res) => {
  try {
    res.status(201).json(await createTask(req.body, optionalUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create task', error);
  }
});

router.use(access.requirePermission('tasks.read'));

router.get('/', async (req, res) => {
  try {
    res.json(await retrieveTasks(optionalUser(req)));
  } catch (error) {
    handleError(res, 'Unable to retrieve tasks', error);
  }
});

router.post('/export', async (req, res) => {
  try {
    const exported = await exportTaskDetails(req.body?.task_ids, optionalUser(req));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.buffer);
  } catch (error) {
    handleError(res, 'Unable to export task details', error);
  }
});

router.put('/:id', async (req, res) => {
  try {
    const task = await updateTask(req.params.id, req.body, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json(task);
  } catch (error) {
    handleError(res, 'Unable to update task', error);
  }
});

router.patch('/:id/status', async (req, res) => {
  try {
    const task = await updateTaskStatus(req.params.id, req.body.status, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json(task);
  } catch (error) {
    handleError(res, 'Unable to update task status', error);
  }
});

router.patch('/:id/review', async (req, res) => {
  try {
    const task = await updateTaskReview(req.params.id, req.body, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json(task);
  } catch (error) {
    handleError(res, 'Unable to update task review', error);
  }
});

router.patch('/:id/reschedule', async (req, res) => {
  try {
    const task = await rescheduleTask(req.params.id, req.body, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json(task);
  } catch (error) {
    handleError(res, 'Unable to reschedule task', error);
  }
});

router.post('/:id/complete', async (req, res) => {
  try {
    const task = await completeTask(req.params.id, req.body, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json(task);
  } catch (error) {
    handleError(res, 'Unable to complete task', error);
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const task = await deleteTask(req.params.id, optionalUser(req));
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    res.json({ id: task.id, message: 'Task deleted successfully' });
  } catch (error) {
    handleError(res, 'Unable to delete task', error);
  }
});

router.get('/:id', async (req, res) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) return res.sendStatus(404);
  const record = await retrieveTask(req.params.id, req.user);
  if (!record) return res.status(404).json({ error: 'Record not found.' });
  res.json(record);
});

module.exports = router;
