const pool = require('../config/db_connection');
const { DEFAULT_MASTER_SETTINGS } = require('../controller/settings');
const { leadOwner } = require('./accessControlService');

// One opportunity per lead. Approval queues are independent of the most recent estimation.
const opportunitySQL = `
SELECT l.id,l.project_name project,l.company_name customer,l.customer_id,l.enquiry_date::text enquiry,
 l.lead_status status,l.segment,coalesce(nullif(c.region,''),l.billing_state) territory,l.enquiry_product product,l.loss_reason reason,
 l.held_at,l.dropped_at,l.expected_closing_date::text closing,l.assigned_to,
 ${leadOwner('l')}::text owner,coalesce(h.entered_at,a.transition) entered,
 q.quotation_number number,q.customer_po_number po,q.order_confirmed_at confirmed,q.customer_po_date::text po_date,
 q.discount_percent discount,q.line_items items,coalesce(q.final_price,q.total_amount,u.quote_value) quote,
 least(s.first_sent,e.sent_to_client_at) sent,
 e.id request,e.status estimation,e.assigned_engineer_id::text estimator,e.assigned_engineer_name engineer,
 e.assigned_at assigned,e.submitted_at submitted,e.engineer_submitted_at completed,
 e.estimation_due_date::text due,u.quote_value estimated,
 a.last_activity, f.overdue_followup, x.submitted_at handover
FROM leads l
LEFT JOIN customers c ON c.id=l.customer_id
LEFT JOIN LATERAL (SELECT * FROM estimation_requests WHERE lead_id=l.id ORDER BY updated_at DESC,id DESC LIMIT 1) e ON true
LEFT JOIN estimation_quote_uploads u ON u.estimation_request_id=e.id
LEFT JOIN LATERAL (SELECT * FROM quotations WHERE lead_id=l.id AND is_current_revision AND status<>'Superseded' ORDER BY revision_number DESC NULLS LAST,id DESC LIMIT 1) q ON true
LEFT JOIN LATERAL (SELECT min(sent_at) first_sent FROM quotations WHERE lead_id=l.id) s ON true
LEFT JOIN LATERAL (SELECT entered_at FROM lead_status_history WHERE lead_id=l.id ORDER BY id DESC LIMIT 1) h ON true
LEFT JOIN LATERAL (SELECT max(created_at) last_activity,
 max(created_at) FILTER (WHERE activity_type='system' AND
   ((l.lead_status='Lost' AND (metadata->>'event'='lead_lost' OR content LIKE 'Opportunity discarded:%'))
    OR (l.lead_status='Proposal Accepted' AND (content='Proposal accepted' OR content LIKE 'Proposal accepted with quotation %'))
    OR (content LIKE 'Lead status changed from %' AND right(content,length(l.lead_status)+4)=' to '||l.lead_status))) transition
 FROM lead_activities WHERE lead_id=l.id) a ON true
LEFT JOIN LATERAL (SELECT min(due_at) overdue_followup FROM lead_followups WHERE lead_id=l.id AND status='Open' AND due_at<now()) f ON true
LEFT JOIN LATERAL (SELECT max(submitted_at) submitted_at FROM crm_erp_handovers WHERE lead_id=l.id AND status IN ('submitted','accepted','project_created')) x ON true`;

const sheetsSQL = `
SELECT p.id sheet,p.lead_id,p.estimation_request_id request,p.status state,p.md_approval_status decision,
 p.sales_data->>'basic_value' basic,p.estimation_data->>'net_margin_percent' margin,
 p.estimation_data->>'overhead_percent' overhead,p.sales_submitted_at received,
 coalesce(p.approval_stage_at,CASE WHEN p.status='submitted_to_head' THEN p.approval_requested_at
 WHEN p.status='submitted_to_estimation' THEN greatest(p.sales_submitted_at,p.md_decided_at) END) since
FROM po_closure_sheets p JOIN estimation_requests er ON er.po_closure_sheet_id=p.id AND er.id=p.estimation_request_id ORDER BY p.updated_at DESC,p.id DESC`;

const peopleSQL = `
SELECT u.id::text id,trim(concat_ws(' ',u.first_name,u.last_name)) name,u.is_active active,
 CASE WHEN u.role='sales_head' THEN u.id::text WHEN count(distinct m.id)=1 THEN min(m.id)::text ELSE '0' END team
FROM users u LEFT JOIN team_members tm ON tm.user_id=u.id
LEFT JOIN teams t ON t.id=tm.team_id AND t.is_active
LEFT JOIN users m ON m.id=t.manager_id AND m.is_active AND m.role='sales_head'
WHERE u.role IN ('sales_head','sales_engineer','salesperson','presales')
GROUP BY u.id ORDER BY name`;

// Only full-scope administrators may reach these short-lived snapshots. Layouts stay per-user.
let reports, configuration;
function invalidate() {
  reports = null;
  configuration = null;
}
function cached(load) {
  const entry = { expires: Date.now() + 15000 };
  entry.promise = load().catch((error) => {
    entry.expires = 0;
    throw error;
  });
  return entry;
}
const rows = async (sql) => (await pool.query(sql)).rows;
function config() {
  if (!configuration || Date.now() >= configuration.expires)
    configuration = cached(async () => {
      const [people, targets, settings] = await Promise.all([
        rows(peopleSQL),
        rows("SELECT user_id::text id,to_char(month,'YYYY-MM') AS month,amount FROM md_targets"),
        rows("SELECT key,value FROM system_settings WHERE key IN ('md_rules','masters')"),
      ]);
      const values = Object.fromEntries(settings.map((r) => [r.key, r.value]));
      return {
        people,
        targets,
        rules: { warning: 80, goal: 100, ...values.md_rules },
        reasons: values.masters?.loss_reasons || DEFAULT_MASTER_SETTINGS.loss_reasons,
      };
    });
  return configuration.promise;
}
function snapshot() {
  if (!reports || Date.now() >= reports.expires)
    reports = cached(async () => {
      const [leads, sheets, settings] = await Promise.all([rows(opportunitySQL), rows(sheetsSQL), config()]);
      return { ...settings, leads, sheets, updated: new Date() };
    });
  return reports.promise;
}
module.exports = { config, snapshot, invalidate };
