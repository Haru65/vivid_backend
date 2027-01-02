const router = require('express').Router();
const pool = require('../config/db_connection');
const access = require('../services/accessControlService');
const { notifyRole, notifyUserId } = require('../services/notificationService');
const { approvePoSheet, declinePoSheet } = require('../services/estimationService');
const { config, snapshot, invalidate } = require('../services/mdSnapshot');
const { storedMasterSettings } = require('../controller/settings');
const { report, date } = require('../services/mdReport');
const widths = {
  sales_team_comparison: 8,
  pipeline_by_stage: 4,
  monthly_orders_target: 4,
  live_deals: 8,
  estimation_performance: 8,
  loss_analysis: 4,
  sales_distribution: 4,
  outcome_summary: 4,
};
const rules = [
  'warning',
  'goal',
  'high',
  'unusual',
  'soon',
  'sla',
  'idle',
  'margin',
  'overhead',
  'discount',
  'stage',
];
function check(valid, message = 'Invalid dashboard settings.') {
  if (!valid) throw Object.assign(new Error(message), { statusCode: 400 });
}
const validDate = (s) =>
  /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && date(new Date(s)) === s;
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.user.role !== 'admin' || req.user.access_role || access.scope(req.user, 'leads.read') !== 'ALL')
    return next(access.denied());
  next();
});
async function executiveSettings() {
  const result = await pool.query("SELECT value FROM system_settings WHERE key='masters'");
  const value = result.rows[0]?.value || {};
  const enabled = storedMasterSettings(value).dashboard_widgets.admin.filter(key => key.startsWith('md_'));
  return { enabled, revisions: value.admin_widget_revisions || {} };
}

router.get('/config', async (req, res) => {
  const [data, layout, masters] = await Promise.all([
    config(),
    pool.query('SELECT widgets FROM md_layouts WHERE user_id=$1', [req.user.id]),
    executiveSettings(),
  ]);
  const saved = layout.rows[0]?.widgets;
  res.json({
    enabled: masters.enabled,
    hidden: masters.enabled.filter(id => saved?.hidden?.[id] === (masters.revisions[id] ?? 0)),
    people: data.people,
    // Legacy arrays contain positions and widths only, without explicit hides.
    layout: Array.isArray(saved) ? saved : saved?.positions,
    rules: data.rules,
    targets: data.targets,
  });
});
router.get('/:section', async (req, res) => {
  const { startDate: a, endDate: b } = req.query;
  if (!['alert', 'approvals', 'watch', 'pipeline_by_stage', 'live_deals'].includes(req.params.section))
    check(
      validDate(a) && validDate(b) && a <= b && Date.parse(b) - Date.parse(a) <= 3660 * 86400000,
      'Select a valid period up to ten years.',
    );
  check(req.params.section !== 'reminderIds');
  const data = await snapshot();
  const today = date(data.updated);
  res.json(
    report(
      data,
      ['alert', 'approvals', 'watch', 'pipeline_by_stage', 'live_deals'].includes(req.params.section)
        ? { ...req.query, startDate: today, endDate: today }
        : req.query,
      req.params.section,
    ),
  );
});
router.put('/layout', async (req, res) => {
  const list = req.body;
  check(
    Array.isArray(list) &&
      new Set(list.map((w) => w?.id)).size === list.length &&
      list.every(
        (w) =>
          typeof w?.id === 'string' &&
          w.id.startsWith('md_') &&
          Number.isInteger(w.width) &&
          w.width >= widths[w.id.slice(3)] &&
          w.width <= 12,
      ),
  );
  const { enabled, revisions } = await executiveSettings();
  const positions = list.map(({ id, width }) => ({ id, width }));
  const visible = new Set(positions.map(w => w.id));
  check(positions.every(w => enabled.includes(w.id)), 'Widget settings changed. Refresh the dashboard.');
  const hidden = Object.fromEntries(enabled.filter(id => !visible.has(id)).map(id => [id, revisions[id] ?? 0]));
  await pool.query(
    'INSERT INTO md_layouts VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET widgets=excluded.widgets',
    [req.user.id, JSON.stringify({ positions, hidden })],
  );
  res.json({ ok: true });
});
router.post('/refresh', (req, res) => {
  invalidate();
  res.json({ ok: true });
});
router.post('/:action', async (req, res) => {
  const { action } = req.params,
    b = req.body || {},
    actor = req.user.id;
  const comments = String(b.comments || '').trim();
  if (['approve', 'reject'].includes(action)) {
    check(Number.isInteger(b.request));
    if (action === 'approve') await approvePoSheet(b.request, req.user);
    else await declinePoSheet(b.request, { comments }, req.user);
    invalidate();
    return res.json({ ok: true });
  }
  let ids;
  if (action === 'remind') {
    invalidate();
    ids = report(await snapshot(), b, 'reminderIds');
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    let count = 1;
    if (action === 'remind') {
      const result = await db.query(
        `WITH waiting AS (
        SELECT id FROM po_closure_sheets WHERE id=ANY($1::int[]) AND status IN ('submitted_to_estimation','estimation_in_progress') FOR UPDATE
      ) INSERT INTO md_events(actor,sheet_id,kind,payload,reminder_day)
      SELECT $2,id,'remind','{}',(now() AT TIME ZONE 'Asia/Kolkata')::date FROM waiting
      ON CONFLICT DO NOTHING RETURNING sheet_id`,
        [ids, actor],
      );
      count = result.rowCount;
      if (count) {
        const notices = await notifyRole(
          'estimation_head',
          {
            title: 'Frontsheet reminder',
            body: req.user.name + ' requested review of ' + count + ' pending frontsheets.',
            category: 'po',
            metadata: { sheets: result.rows.map((r) => r.sheet_id) },
          },
          db,
        );
        check(notices.length, 'No active Estimation Head found.');
      }
    } else {
      if (action === 'ask') {
        check(comments && comments.length <= 2000, 'Add a clarification request.');
        const { rows } = await db.query(
          "SELECT estimation_request_id,approval_requested_by_user_id FROM po_closure_sheets WHERE id=$1 AND status='submitted_to_head' AND md_approval_status='pending' FOR UPDATE",
          [b.sheet],
        );
        check(rows.length, 'This approval is no longer pending.');
        const sheet = rows[0],
          msg = {
            title: 'Frontsheet clarification requested',
            body: req.user.name + ' — ' + comments,
            category: 'po',
            link_type: 'estimation_request',
            link_id: sheet.estimation_request_id,
          };
        if (!(await notifyUserId(sheet.approval_requested_by_user_id, msg, db)))
          check((await notifyRole('estimation_head', msg, db)).length, 'No recipient found.');
      } else if (action === 'rules') {
        check(
          Object.keys(b).every(
            (k) => rules.includes(k) && Number.isFinite(b[k]) && b[k] >= 0 && b[k] < 1e12,
          ) && b.goal > b.warning,
          'Check thresholds. Green must exceed amber.',
        );
        await db.query(
          "INSERT INTO system_settings(key,value) VALUES('md_rules',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
          [b],
        );
      } else if (action === 'target') {
        check(validDate(b.month + '-01') && /^\d{1,12}(\.\d{1,2})?$/.test(b.amount));
        const result = await db.query(
          `INSERT INTO md_targets SELECT id,$2::date,$3::numeric FROM users WHERE id=$1 AND role IN ('sales_head','sales_engineer','salesperson','presales')
          ON CONFLICT(user_id,month) DO UPDATE SET amount=excluded.amount`,
          [b.id, b.month + '-01', b.amount],
        );
        check(result.rowCount);
      } else if (action === 'dates') {
        check((!b.closing || validDate(b.closing)) && (!b.due || validDate(b.due)));
        check(
          (await db.query('UPDATE leads SET expected_closing_date=$2 WHERE id=$1', [b.id, b.closing || null]))
            .rowCount,
        );
        if (b.request)
          check(
            (
              await db.query(
                'UPDATE estimation_requests SET estimation_due_date=$3 WHERE lead_id=$1 AND id=$2',
                [b.id, b.request, b.due || null],
              )
            ).rowCount,
          );
      } else check(false);
      await db.query('INSERT INTO md_events(actor,sheet_id,kind,payload) VALUES($1,$2,$3,$4)', [
        actor,
        action === 'ask' ? b.sheet : null,
        action,
        b,
      ]);
    }
    await db.query('COMMIT');
    invalidate();
    res.json({ count });
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
});
router.use((err, req, res, next) => {
  if (!err.statusCode) console.error('MD dashboard', err);
  res
    .status(err.statusCode || 500)
    .json({ error: err.statusCode ? err.message : 'Dashboard data unavailable.' });
});
module.exports = router;
