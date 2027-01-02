const { standardSales, standardEstimation } = require('./standardFrontsheet');
const access = require('./accessControlService');

const pool = require('../config/db_connection');
const { createQuotation, createQuotationRevision, updateQuotation } = require('../controller/quotations');
const { logLeadActivity } = require('../controller/leads');
const { createNotification, notifyLeadClassificationChange, notifyRole, notifyUserId } = require('./notificationService');
const { getMasterSettings } = require('../controller/settings');
const {
  PDFDocument,
  StandardFonts,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  rectangle,
  clip,
  endPath,
} = require('pdf-lib');
const fs = require('fs');
const path = require('path');

const HEAD_ROLES = new Set(['admin', 'sales_head', 'estimation_head']);
const SALES_ROLES = new Set(['admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales']);
const ESTIMATION_ROLES = new Set(['admin', 'estimation_head', 'estimation_manager', 'estimation_engineer']);
const ESTIMATION_CONTRIBUTOR_ROLES = new Set(['estimation_manager', 'estimation_engineer']);
const ASSIGNED_ESTIMATION_ROLES = new Set(['estimation_manager', 'estimation_engineer']);
const INDIVIDUAL_SALES_ROLES = new Set(['sales_engineer', 'salesperson']);
const ESTIMATION_WORKFLOW_ROLES = new Set(['admin', 'sales_head', 'sales_engineer', 'salesperson', 'estimation_head', 'estimation_manager', 'estimation_engineer']);
let uploadedQuotationBackfillComplete = false;

function appError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function actorName(user) {
  return user?.name || 'Workspace user';
}

function isSalesHead(user) {
  return ['admin', 'sales_head'].includes(user?.role);
}

function isEstimationHead(user) {
  return ['admin', 'estimation_head'].includes(user?.role);
}

function requireSales(user) {
  if (!SALES_ROLES.has(user?.role)) throw appError('Only sales users can submit enquiries to estimation.', 403);
}

function requireEstimation(user) {
  if (!ESTIMATION_ROLES.has(user?.role)) throw appError('Only estimation users can work on estimation requests.', 403);
}

function requireEstimationHead(user) {
  if (!isEstimationHead(user)) throw appError('Only estimation head can assign or approve estimation work.', 403);
}

function requireEstimationAllocator(user) {
  if (!['admin', 'estimation_head', 'estimation_manager'].includes(user?.role)) {
    throw appError('Only the Estimation Head or Estimation Manager can allot estimation work.', 403);
  }
}

function requireEstimationDeletion(user) {
  if (!['estimation_head', 'estimation_manager'].includes(user?.role)) {
    throw appError('Only the Estimation Head or Estimation Manager can delete an estimation.', 403);
  }
}

function requireAdmin(user) {
  if (user?.role !== 'admin') throw appError('Only Admin can approve or decline a Frontsheet approval request.', 403);
}

function text(value, field, maxLength, required = false) {
  const result = String(value || '').trim();
  if (!result) {
    if (required) throw appError(`${field} is required.`);
    return null;
  }
  if (result.length > maxLength) throw appError(`${field} is too long.`);
  return result;
}

function initialsFromText(value, fallback = 'VIVID') {
  const words = String(value || '').replace(/[^a-zA-Z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 4);
  const initials = words.map((word) => word[0]).join('').toUpperCase();
  return initials || fallback;
}

function productCode(value) {
  const first = String(value || '').replace(/[^a-zA-Z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)[0];
  return (first || 'PROJECT').slice(0, 8).toUpperCase();
}

function autoPoNumber(request) {
  const sourceDate = request.updated_at || request.submitted_at || new Date();
  const year = new Date(sourceDate).getFullYear();
  const serial = String(request.id || request.lead_id || 1).padStart(3, '0');
  return `${initialsFromText(request.company_name)}/PO/${productCode(request.enquiry_product)}/${year}/${serial}`;
}

const SELECT_REQUEST = `
  er.*,
  COALESCE(er.project_name, l.project_name) AS project_name,
  l.company_name,
  l.contact_person_name,
  l.contact_person_email,
  l.contact_person_phone,
  l.enquiry_notes AS enquiry_notes,
  l.billing_state,
  l.billing_city,
  l.billing_pincode,
  l.precise_location,
  l.lead_status,
  (SELECT c.region FROM customers c WHERE c.id = l.customer_id) AS region,
  l.enquiry_state,
  l.sales_approval_status,
  COALESCE(REGEXP_REPLACE(q.quotation_number, '-R[0-9]+$', '', 'i'), equ.quotation_number) AS quotation_number,
  q.revision_number AS quotation_revision_number,
  q.status AS quotation_status,
  COALESCE(q.total_amount, equ.quote_value) AS quotation_total,
  q.technical_notes_data,
  q.created_at AS quotation_created_at,
  q.customer_po_number, q.customer_po_date::text AS customer_po_date,
  CASE WHEN q.final_price IS NOT NULL THEN ROUND(q.final_price / (1 + COALESCE(q.gst_rate, 0) / 100.0), 2)
       ELSE COALESCE(q.total_amount - COALESCE(q.gst_amount, 0), equ.quote_value)
  END AS quotation_ex_gst,
  equ.id AS uploaded_quote_id,
  equ.quotation_number AS uploaded_quotation_number,
  equ.revision_number AS uploaded_revision_number,
  equ.filename AS uploaded_quote_filename,
  equ.mime_type AS uploaded_quote_mime_type,
  equ.file_size AS uploaded_quote_file_size,
  equ.quote_value AS uploaded_quote_value,
  equ.remarks AS uploaded_quote_remarks,
  equ.uploaded_by_user_id AS uploaded_quote_by_user_id,
  equ.uploaded_by_name AS uploaded_quote_by_name,
  equ.uploaded_at AS uploaded_quote_at,
  pcs.sales_data AS po_sales_data,
  pcs.estimation_data AS po_estimation_data,
  pcs.status AS po_sheet_status,
  pcs.sales_submitted_by_name AS po_sales_submitted_by_name,
  pcs.sales_submitted_at AS po_sales_submitted_at,
  pcs.estimation_filled_by_name AS po_estimation_filled_by_name,
  pcs.estimation_filled_at AS po_estimation_filled_at,
  pcs.head_approved_by_name AS po_head_approved_by_name,
  pcs.head_approved_at AS po_head_approved_at,
  pcs.approval_required AS po_approval_required,
  pcs.approval_requested_by_name AS po_approval_requested_by_name,
  pcs.approval_requested_at AS po_approval_requested_at,
  pcs.md_approval_status AS po_md_approval_status,
  pcs.md_decided_by_name AS po_md_decided_by_name,
  pcs.md_decided_at AS po_md_decided_at,
  pcs.md_decision_comments AS po_md_decision_comments,
  pcs.order_finalized_by_name AS po_order_finalized_by_name,
  pcs.order_finalized_at AS po_order_finalized_at
`;

function requestQuery(where = '', order = `ORDER BY CASE l.sales_approval_status
    WHEN 'Vivid Approved' THEN 1
    WHEN 'OEM Approved' THEN 2
    ELSE 3
  END, er.updated_at DESC, er.id DESC`, fields = []) {
  return `
    SELECT ${[SELECT_REQUEST, ...fields].join(', ')}
    FROM estimation_requests er
    JOIN leads l ON l.id = er.lead_id
    LEFT JOIN quotations q ON q.id = er.quotation_id
    LEFT JOIN estimation_quote_uploads equ ON equ.estimation_request_id = er.id
    LEFT JOIN po_closure_sheets pcs ON pcs.id = er.po_closure_sheet_id
    ${where}
    ${order}
  `;
}

function canViewRequest(user, request) {
  if (['admin', 'estimation_head', 'estimation_manager', 'sales_head'].includes(user?.role) || user?.role === 'presales') return true;
  const assignedEstimator = ESTIMATION_CONTRIBUTOR_ROLES.has(user?.role)
    && String(request.assigned_engineer_id || '') === String(user.id || '');
  const ownsSalesRequest = INDIVIDUAL_SALES_ROLES.has(user?.role)
    && (request.sales_owner_name === user.name
      || request.requested_by_name === user.name
      || String(request.sales_owner_id || '') === String(user.id || ''));
  if (ASSIGNED_ESTIMATION_ROLES.has(user?.role)) {
    return request.status !== 'revision_requested_by_sales' && assignedEstimator;
  }
  if (INDIVIDUAL_SALES_ROLES.has(user?.role)) {
    return ownsSalesRequest;
  }
  return false;
}

function canReadFullFrontsheet(user) {
  return user?.role === 'sales_head' || ESTIMATION_ROLES.has(user?.role);
}

function scopeRequestForPoAccess(request, user) {
  if (request.can_view_frontsheet === false) {
    return Object.fromEntries(Object.entries(request).filter(([key]) => !key.startsWith('po_') && !['customer_po_number', 'customer_po_date', 'quotation_ex_gst'].includes(key)));
  }
  if (canReadFullFrontsheet(user)) return request;
  return {
    ...request,
    po_estimation_data: null,
    po_estimation_filled_at: null,
    po_head_approved_at: null,
  };
}

function scopePoSheetForUser(sheet, user) {
  if (canReadFullFrontsheet(user)) return sheet;
  return {
    ...sheet,
    estimation_data: null,
    estimation_filled_by_user_id: null,
    estimation_filled_by_name: null,
    estimation_filled_at: null,
    head_approved_by_user_id: null,
    head_approved_by_name: null,
    head_approved_at: null,
    changes_requested_by_user_id: null,
    changes_requested_by_name: null,
    changes_requested_at: null,
    changes_requested_reason: null,
    ready_for_erp_at: null,
  };
}

function estimationFilter(user, actor) {
  const owner = user.role === 'presales' ? 'er.sales_owner_id' : 'er.assigned_engineer_id';
  const filter = access.ownerFilter(user, 'estimation.read', owner, actor);
  return user.role === 'estimation_engineer' && !user.access_role
    ? `(${filter} AND er.status <> 'revision_requested_by_sales')` : filter;
}

function scopedRequestQuery(user, actor, where) {
  const fields = ['frontsheet', 'reports'].filter(name => user.permissions?.[name + '.read'])
    .map(name => `COALESCE(${access.ownerFilter(user, name + '.read', 'er.assigned_engineer_id', actor)}, FALSE) AS can_view_${name}`);
  return requestQuery(where, undefined, fields);
}

function requireFrontsheet(request) {
  if (request.can_view_frontsheet === false) throw access.denied();
}

async function getVisibleRequest(id, user, client = pool) {
  if (!user.permissions?.['estimation.read']) return getRequest(id, user, client);
  const result = await client.query(scopedRequestQuery(user, '$2',
    `WHERE er.id=$1 AND $2::bigint IS NOT NULL AND ${estimationFilter(user, '$2')}`), [id, user.id]);
  if (!result.rows.length) throw appError('Estimation request not found.', 404);
  return scopeRequestForPoAccess(result.rows[0], user);
}

// Sales actions continue to require visibility of the underlying lead.
async function getRequest(id, user, client = pool) {
  if (access.estimationRoles.includes(user.role) && user.permissions?.['estimation.read']) {
    return getVisibleRequest(id, user, client);
  }
  const result = access.roles.includes(user.role)
    ? await client.query(requestQuery(`WHERE er.id=$1 AND $2::bigint IS NOT NULL AND ${access.leadFilter(user, 'l', '$2')}`), [id, user.id])
    : await client.query(requestQuery('WHERE er.id = $1'), [id]);
  const request = result.rows[0];
  if (!request) throw appError('Estimation request not found.', 404);
  if (!canViewRequest(user, request)) throw appError('You cannot view this estimation request.', 403);
  return scopeRequestForPoAccess(request, user);
}

// Old assignments can retain a user ID without a display name, including inactive users.
async function fillMissingAssignmentNames(rows) {
  const fields = [
    ['assigned_engineer_id', 'assigned_engineer_name'],
    ['sales_owner_id', 'sales_owner_name'],
    ['requested_by_user_id', 'requested_by_name'],
  ];
  const missing = new Set();
  for (const row of rows) {
    for (const [id, name] of fields) {
      if (row[id] && !row[name]?.trim()) missing.add(String(row[id]));
    }
  }
  if (!missing.size) return rows;
  const users = await pool.query(
    'SELECT id, first_name, last_name FROM users WHERE id = ANY($1::bigint[])',
    [[...missing]],
  );
  const names = new Map(users.rows.map(user => [String(user.id), [user.first_name, user.last_name].filter(Boolean).join(' ').trim()]));
  for (const row of rows) {
    for (const [id, name] of fields) {
      const displayName = names.get(String(row[id]));
      if (!row[name]?.trim() && displayName) row[name] = displayName;
    }
  }
  return rows;
}

async function listEstimationRequests(user) {
  await backfillUploadedQuotationNumbers();
  let result;
  if (user.permissions?.['estimation.read']) {
    result = await pool.query(scopedRequestQuery(user, '$1', `WHERE $1::bigint IS NOT NULL AND ${estimationFilter(user, '$1')}`), [user.id]);
  } else if (access.roles.includes(user.role)) {
    const fields = user.role === 'sales_head'
      ? [`COALESCE(${access.salesPerformanceFilter('l', '$1')}, FALSE) AS in_sales_team`]
      : [];
    result = await pool.query(requestQuery(`WHERE $1::bigint IS NOT NULL AND ${access.leadFilter(user, 'l', '$1')}`, undefined, fields), [user.id]);
  } else if (['estimation_head', 'estimation_manager'].includes(user.role)) {
    result = await pool.query(requestQuery());
  } else if (ASSIGNED_ESTIMATION_ROLES.has(user?.role)) {
    result = await pool.query(requestQuery("WHERE er.assigned_engineer_id = $1 AND er.status <> 'revision_requested_by_sales'"), [user.id]);
  } else {
    result = await pool.query(requestQuery('WHERE er.requested_by_name = $1 OR er.sales_owner_name = $1 OR er.sales_owner_id = $2'), [actorName(user), user?.id || null]);
  }
  return fillMissingAssignmentNames(result.rows.map((request) => scopeRequestForPoAccess(request, user)));
}

// Cross-team rows expose only the dashboard fields needed for each authorized tab.
async function listAdditionalPerformance(user) {
  if (user.role !== 'sales_head') throw access.denied();
  if (access.scope(user, 'leads.read') === 'ALL') return [];
  const result = await pool.query(
    `SELECT DISTINCT ON (er.lead_id)
       er.status, er.submitted_at, l.enquiry_date, er.assigned_engineer_id, er.assigned_engineer_name,
       er.sales_owner_id, er.sales_owner_name, er.requested_by_user_id, er.requested_by_name,
       CASE WHEN EXISTS (
         SELECT 1 FROM users seller
         WHERE seller.role IN ('sales_engineer','salesperson','presales') AND (
           seller.id IN (er.sales_owner_id, er.requested_by_user_id)
           OR (er.sales_owner_id IS NULL AND LOWER(TRIM(er.sales_owner_name)) = LOWER(TRIM(CONCAT_WS(' ',seller.first_name,seller.last_name))))
           OR (er.requested_by_user_id IS NULL AND LOWER(TRIM(er.requested_by_name)) = LOWER(TRIM(CONCAT_WS(' ',seller.first_name,seller.last_name))))
         )
       ) THEN jsonb_build_object(
         'id', er.id, 'lead_id', er.lead_id, 'company_name', l.company_name,
         'project_name', COALESCE(er.project_name, l.project_name), 'enquiry_product', er.enquiry_product,
         'enquiry_state', l.enquiry_state, 'updated_at', er.updated_at, 'sales_priority_order', er.sales_priority_order,
         'quotation_id', er.quotation_id, 'uploaded_quote_id', equ.id,
         'quotation_number', COALESCE(REGEXP_REPLACE(q.quotation_number, '-R[0-9]+$', '', 'i'), equ.quotation_number),
         'quotation_total', COALESCE(q.total_amount, equ.quote_value)
       ) END AS sales_details,
       CASE WHEN EXISTS (
         SELECT 1 FROM users engineer
         WHERE engineer.role = 'estimation_engineer' AND (
           engineer.id = er.assigned_engineer_id
           OR (er.assigned_engineer_id IS NULL AND NULLIF(LOWER(TRIM(er.assigned_engineer_name)), '') =
             LOWER(TRIM(CONCAT_WS(' ', engineer.first_name, engineer.last_name))))
         )
       ) THEN jsonb_build_object(
         'id', er.id, 'lead_id', er.lead_id, 'company_name', l.company_name,
         'project_name', COALESCE(er.project_name, l.project_name), 'enquiry_product', er.enquiry_product,
         'enquiry_state', l.enquiry_state, 'updated_at', er.updated_at,
         'estimation_priority_order', er.estimation_priority_order,
         'quotation_number', COALESCE(REGEXP_REPLACE(q.quotation_number, '-R[0-9]+$', '', 'i'), equ.quotation_number)
       ) END AS estimation_details
     FROM estimation_requests er JOIN leads l ON l.id = er.lead_id
     LEFT JOIN quotations q ON q.id = er.quotation_id
     LEFT JOIN estimation_quote_uploads equ ON equ.estimation_request_id = er.id
     WHERE $1::bigint IS NOT NULL AND LEFT(er.status, 3) <> 'po_'
       AND NOT COALESCE(${access.leadFilter(user, 'l', '$1')}, FALSE)
     ORDER BY er.lead_id, er.updated_at DESC, er.id DESC`,
    [user.id],
  );
  return fillMissingAssignmentNames(result.rows);
}

async function reorderTeamPriorities(data, user) {
  const team = String(data?.team || '').trim().toLowerCase();
  if (!['estimation', 'sales'].includes(team)) throw appError('Priority team must be estimation or sales.');
  const allowed = team === 'estimation'
    ? ['admin', 'estimation_head'].includes(user?.role)
    : team === 'sales' && ['admin', 'sales_head'].includes(user?.role);
  if (!allowed) throw appError(`Only the ${team === 'sales' ? 'Sales Head' : 'Estimation Head'} can prioritize these enquiries.`, 403);
  const engineerId = Number(data?.engineer_id);
  const requestIds = Array.isArray(data?.request_ids) ? data.request_ids.map(Number) : [];
  if (!Number.isSafeInteger(engineerId) || engineerId <= 0) throw appError('Choose a valid engineer.');
  if (!requestIds.length || requestIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(requestIds).size !== requestIds.length) {
    throw appError('Provide a valid enquiry priority order.');
  }
  const engineerResult = await pool.query(
    `SELECT id, first_name, last_name, role FROM users WHERE id = $1 AND is_active = TRUE`,
    [engineerId],
  );
  const engineer = engineerResult.rows[0];
  const validRoles = team === 'estimation' ? ['estimation_manager', 'estimation_engineer'] : ['sales_engineer', 'salesperson', 'presales'];
  if (!engineer || !validRoles.includes(engineer.role)) throw appError('The selected engineer is not available for this team.');
  const engineerName = [engineer.first_name, engineer.last_name].filter(Boolean).join(' ').trim().toLowerCase();
  const requests = await pool.query(
    `SELECT id, assigned_engineer_id, assigned_engineer_name, sales_owner_id, sales_owner_name, requested_by_user_id, requested_by_name
     FROM estimation_requests
     WHERE id = ANY($1::int[]) AND $2::bigint IS NOT NULL
       AND ${team === 'sales' ? `EXISTS (SELECT 1 FROM leads l WHERE l.id=estimation_requests.lead_id AND ${access.leadFilter(user, 'l', '$2')} AND ${user.role === 'sales_head' ? access.salesPerformanceFilter('l', '$2') : 'TRUE'})` : user.permissions?.['estimation.read'] ? access.ownerFilter(user, 'estimation.read', 'assigned_engineer_id', '$2') : 'TRUE'}`,
    [requestIds, user.id],
  );
  const belongsToEngineer = (request) => team === 'estimation'
    ? (String(request.assigned_engineer_id || '') === String(engineerId)
      || (!request.assigned_engineer_id && String(request.assigned_engineer_name || '').trim().toLowerCase() === engineerName))
    : (String(request.sales_owner_id || '') === String(engineerId)
      || String(request.requested_by_user_id || '') === String(engineerId)
      || [request.sales_owner_name, request.requested_by_name].some((name) => String(name || '').trim().toLowerCase() === engineerName));
  if (requests.rows.length !== requestIds.length || requests.rows.some((request) => !belongsToEngineer(request))) {
    throw appError('Every enquiry must belong to the selected engineer.', 409);
  }
  const column = team === 'estimation' ? 'estimation_priority_order' : 'sales_priority_order';
  const result = await pool.query(
    `UPDATE estimation_requests AS request
     SET ${column} = priority.position::integer
     FROM UNNEST($1::int[]) WITH ORDINALITY AS priority(id, position)
     WHERE request.id = priority.id
     RETURNING request.id, request.${column}`,
    [requestIds],
  );
  return { team, engineer_id: engineerId, priorities: result.rows };
}

async function updateEnquiryState(id, data, user) {
  if (user?.role !== 'estimation_head') {
    throw appError('Only the Estimation Head can change the enquiry classification here.', 403);
  }
  const request = await getRequest(id, user);
  const note = text(typeof data?.note === 'string' ? data.note : '', 'Change note', 1000, true);
  const approval = data.sales_approval_status !== undefined;
  if (approval === (data.enquiry_state !== undefined)) {
    throw appError('Change one classification at a time.');
  }
  const field = approval ? 'sales_approval_status' : 'enquiry_state';
  const label = approval ? 'Approval status' : 'Enquiry state';
  const options = approval ? ['Vivid Approved', 'Vivid Not Approved', 'OEM Approved'] : ['Purchase', 'Tender', 'Budget'];
  const next = text(data[field], label, 30, true);
  if (!options.includes(next)) throw appError(`${label} must be one of: ${options.join(', ')}.`);
  const previous = request[field];
  if (data.previous !== undefined && data.previous !== previous) {
    throw appError('The enquiry changed. Refresh and try again.', 409);
  }
  if (previous === next) return request;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE leads SET ${field} = $1 WHERE id = $2 AND ${field} IS NOT DISTINCT FROM $3`,
      [next, request.lead_id, previous],
    );
    if (!result.rowCount) throw appError('The enquiry changed. Refresh and try again.', 409);
    await client.query('UPDATE estimation_requests SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
    const activity = await logLeadActivity(request.lead_id, {
      activity_type: 'system',
      content: `${label} changed from ${previous} to ${next}. Note: ${note}`,
      metadata: { event: 'estimation_classification_changed', estimation_request_id: Number(id), field, previous, next, note },
    }, user, client);
    if (!activity) throw appError('Unable to save the change note.', 500);
    await notifyLeadClassificationChange({
      leadId: request.lead_id,
      companyName: request.company_name,
      projectName: request.project_name,
      previousClassification: previous,
      nextClassification: next,
      changedBy: user,
    }, client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return getRequest(id, user);
}

async function submitLeadToEstimation(leadId, user) {
  requireSales(user);
  const client = await pool.connect();
  let request;
  try {
    await client.query('BEGIN');
    const leadResult = await client.query(
      `SELECT id, customer_id, company_name, project_name, lead_status, assigned_to, NULLIF(to_jsonb(leads)->>'sales_owner_id', '')::BIGINT AS sales_owner_id, segment, site_location,
              consultant, enquiry_product, enquiry_notes, requirements_summary
       FROM leads
       WHERE id = $1 AND $2::bigint IS NOT NULL AND ${access.leadFilter(user, 'leads', '$2')}
       FOR UPDATE`,
      [leadId, user.id],
    );
    const lead = leadResult.rows[0];
    if (!lead) throw appError('Lead not found.', 404);
    if (['On Hold', 'Dropped', 'Lost'].includes(lead.lead_status)) {
      throw appError(`A ${String(lead.lead_status).toLowerCase()} lead cannot be submitted to estimation.`, 409);
    }
    if (INDIVIDUAL_SALES_ROLES.has(user?.role)
      && String(lead.sales_owner_id || '') !== String(user?.id || '')
      && lead.assigned_to !== actorName(user)) {
      throw appError('You can submit only leads assigned to you.', 403);

    }
    const existing = await client.query(
      `SELECT id FROM estimation_requests
       WHERE lead_id = $1 AND status NOT IN ('cancelled', 'discarded', 'dropped')
       LIMIT 1`,
      [lead.id],
    );
    if (existing.rows[0]) throw appError('This lead is already in estimation workflow.', 409);

    const head = await client.query(
      `SELECT id, first_name, last_name FROM users
       WHERE is_active = TRUE AND role = 'estimation_head'
       ORDER BY id ASC LIMIT 1`,
    );
    const estimationHead = head.rows[0] || null;
    const headName = estimationHead ? [estimationHead.first_name, estimationHead.last_name].filter(Boolean).join(' ') : null;

    const insert = await client.query(
      `INSERT INTO estimation_requests (
        lead_id, customer_id, requested_by_user_id, requested_by_name, sales_owner_id, sales_owner_name,
        estimation_head_id, estimation_head_name, status, segment, project_name, site_location, consultant,
        enquiry_product, enquiry_notes, requirements_summary
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'submitted', $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        lead.id,
        lead.customer_id || null,
        user?.id || null,
        actorName(user),
        lead.sales_owner_id || (INDIVIDUAL_SALES_ROLES.has(user?.role) ? user?.id : null),
        lead.assigned_to || actorName(user),
        estimationHead?.id || null,
        headName,
        lead.segment || null,
        lead.project_name || null,
        lead.site_location || null,
        lead.consultant || null,
        lead.enquiry_product || null,
        lead.enquiry_notes || null,
        lead.requirements_summary || null,
      ],
    );
    request = insert.rows[0];

    await client.query(
      `UPDATE leads SET lead_status = 'Qualified' WHERE id = $1`,
      [lead.id],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await logLeadActivity(leadId, {
    activity_type: 'system',
    content: `Enquiry submitted to estimation${request.estimation_head_name ? ` head ${request.estimation_head_name}` : ''}`,
  }, user);
  const notification = {
    title: 'New enquiry for estimation',
    body: `${request.sales_owner_name || request.requested_by_name} submitted ${request.project_name || request.enquiry_product || 'an enquiry'} for ${request.company_name || `lead #${leadId}`}.`,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  };
  if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, notification);
  else await notifyRole('estimation_head', notification);
  return getRequest(request.id, user);
}

async function assignRequest(id, data, user) {
  const scoped = !!user.permissions?.['estimation.assign'];
  if (!scoped) requireEstimationAllocator(user);
  const engineerId = Number(data.engineer_id);
  if (!Number.isInteger(engineerId) || engineerId <= 0) throw appError('Estimation engineer is required.');
  const notes = text(data.assignment_notes, 'Assignment notes', 2000);
  const initiallyAssignableStatuses = new Set(['submitted', 'assigned', 'revision_requested']);
  const replaceableStatuses = new Set([
    'submitted',
    'assigned',
    'in_progress',
    'submitted_for_review',
    'revision_requested_by_sales',
    'revision_requested',
    'revision_in_progress',
    'revision_submitted_for_review',
    'on_hold',
  ]);
  const client = await pool.connect();
  let request;
  let engineerName;
  let previousEngineerId;
  let previousEngineerName;
  let isReplacement = false;
  try {
    await client.query('BEGIN');
    if (scoped) await access.target(user, 'estimation.assign', engineerId, client);
    request = await getVisibleRequest(id, user, client);
    previousEngineerId = request.assigned_engineer_id;
    previousEngineerName = request.assigned_engineer_name;
    isReplacement = Boolean(previousEngineerId) && String(previousEngineerId) !== String(engineerId);
    if (String(previousEngineerId || '') === String(engineerId)) throw appError('Select a different estimation engineer.');
    if (isReplacement ? !replaceableStatuses.has(request.status) : !initiallyAssignableStatuses.has(request.status)) {
      throw appError(isReplacement
        ? 'The estimation engineer can be replaced only while the enquiry is active.'
        : 'Only submitted or revision-requested estimation work can be assigned.', 409);
    }
    const engineer = await client.query(
      `SELECT id, first_name, last_name FROM users
       WHERE id = $1 AND is_active = TRUE AND role IN ('estimation_manager', 'estimation_engineer')`,
      [engineerId],
    );
    if (!engineer.rows[0]) throw appError('Select an active estimation manager or estimation engineer.', 404);
    engineerName = [engineer.rows[0].first_name, engineer.rows[0].last_name].filter(Boolean).join(' ');
    const updated = await client.query(
      `UPDATE estimation_requests
       SET assigned_engineer_id = $1,
           assigned_engineer_name = $2,
           estimation_head_id = COALESCE(estimation_head_id, $3),
           estimation_head_name = COALESCE(estimation_head_name, $4),
           assignment_notes = CASE WHEN $7::boolean AND $5::text IS NULL THEN assignment_notes ELSE $5::text END,
           status = CASE
             WHEN $7::boolean AND status = 'submitted_for_review' THEN 'in_progress'
             WHEN $7::boolean AND status = 'revision_submitted_for_review' THEN 'revision_in_progress'
             WHEN $7::boolean THEN status
             WHEN status = 'revision_requested' THEN 'revision_requested'
             ELSE 'assigned'
           END,
           status_before_hold = CASE
             WHEN $7::boolean AND status = 'on_hold' AND status_before_hold = 'submitted_for_review' THEN 'in_progress'
             WHEN $7::boolean AND status = 'on_hold' AND status_before_hold = 'revision_submitted_for_review' THEN 'revision_in_progress'
             ELSE status_before_hold
           END,
           estimation_priority_order = CASE WHEN $7::boolean THEN NULL ELSE estimation_priority_order END,
           assigned_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6
       RETURNING *`,
      [engineerId, engineerName, isEstimationHead(user) ? user?.id || null : null, isEstimationHead(user) ? actorName(user) : null, notes, id, isReplacement],
    );
    request = updated.rows[0];
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: isReplacement
      ? `Estimation engineer replaced: ${previousEngineerName || 'previous engineer'} → ${engineerName}${notes ? `. Note: ${notes}` : ''}`
      : `Estimation assigned to ${engineerName}`,
    metadata: {
      event: isReplacement ? 'estimation_engineer_replaced' : 'estimation_assigned',
      estimation_request_id: Number(id),
      previous_engineer_id: previousEngineerId || null,
      previous_engineer_name: previousEngineerName || null,
      engineer_id: engineerId,
      engineer_name: engineerName,
      notes,
    },
  }, user);
  if (isReplacement && previousEngineerId) {
    await notifyUserId(previousEngineerId, {
      title: 'Estimation enquiry reassigned',
      body: `${actorName(user)} reassigned ${request.company_name || `lead #${request.lead_id}`} to ${engineerName}.`,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    });
  }
  await notifyUserId(engineerId, {
    title: isReplacement ? 'Estimation enquiry transferred to you' : 'Estimation request assigned',
    body: `${actorName(user)} ${isReplacement ? 'transferred' : 'assigned'} ${request.enquiry_product || 'an enquiry'} for ${request.company_name || `lead #${request.lead_id}`} to you.`,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  });
  if (scoped && access.estimationRoles.includes(user.role) && access.scope(user, 'estimation.read') !== 'ALL') {
    // Reassigning a request can remove it from the allocator's visible queue.
    try { return await getVisibleRequest(id, user); }
    catch (error) { if (error.statusCode === 404) return { id: request.id }; throw error; }
  }
  return getVisibleRequest(id, user);
}

function uploadedPdfFilename(value) {
  let decoded = String(value || 'estimation-quotation.pdf');
  try { decoded = decodeURIComponent(decoded); } catch {}
  const filename = decoded
    .replace(/[\\/\r\n\0"]/g, '_')
    .replace(/[^\p{L}\p{N}._ ()-]/gu, '_')
    .trim()
    .slice(0, 255);
  if (!filename || !filename.toLowerCase().endsWith('.pdf')) {
    throw appError('Upload a PDF file with a .pdf extension.');
  }
  return filename;
}

function uploadedQuoteValue(value) {
  const amount = Number(String(value ?? '').replace(/,/g, '').trim());
  if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999.99) {
    throw appError('Enter a valid quotation value greater than zero.');
  }
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function uploadedQuotationNumber(value) {
  let decoded = String(value || '');
  try { decoded = decodeURIComponent(decoded); } catch {}
  const quotationNumber = decoded.trim();
  if (!quotationNumber) throw appError('Enter the quotation number provided by Estimation.');
  if (quotationNumber.length > 80) throw appError('Quotation number must be 80 characters or fewer.');
  if (/[\r\n\0]/.test(quotationNumber)) throw appError('Quotation number contains invalid characters.');
  return quotationNumber;
}

function quotationNumberFormat(settings = {}) {
  const numbering = settings.quotation_numbering || {};
  return {
    prefix: String(numbering.prefix || 'QT'),
    separator: ['', '-', '/'].includes(numbering.separator) ? numbering.separator : '-',
    padding: Number.isInteger(Number(numbering.padding)) ? Number(numbering.padding) : 5,
  };
}

function requestQuotationNumber(request) {
  return request.quotation_number || request.uploaded_quotation_number || 'quotation';
}

async function nextUploadedQuotationNumber(db, format) {
  const sequence = await db.query(`SELECT nextval('quotation_number_seq') AS number`);
  return `${format.prefix}${format.separator}${String(sequence.rows[0].number).padStart(format.padding, '0')}`;
}

async function backfillUploadedQuotationNumbers() {
  if (uploadedQuotationBackfillComplete) return;
  const settings = await getMasterSettings();
  const format = quotationNumberFormat(settings);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const missing = await client.query(
      `SELECT id
       FROM estimation_quote_uploads
       WHERE quotation_number IS NULL
       ORDER BY id
       FOR UPDATE`,
    );
    for (const upload of missing.rows) {
      const quotationNumber = await nextUploadedQuotationNumber(client, format);
      await client.query(
        `UPDATE estimation_quote_uploads
         SET quotation_number = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [quotationNumber, upload.id],
      );
    }
    await client.query(
      `UPDATE lead_activities AS activity
       SET content = REPLACE(activity.content, upload.filename, upload.quotation_number)
       FROM estimation_requests AS request
       JOIN estimation_quote_uploads AS upload
         ON upload.estimation_request_id = request.id
       WHERE activity.lead_id = request.lead_id
         AND activity.activity_type = 'system'
         AND upload.quotation_number IS NOT NULL
         AND POSITION(upload.filename IN activity.content) > 0`,
    );
    await client.query('COMMIT');
    uploadedQuotationBackfillComplete = true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function uploadRequestQuotationPdf(id, pdfData, metadata, user) {
  requireEstimation(user);
  const request = await getRequest(id, user);
  const isEngineer = ESTIMATION_CONTRIBUTOR_ROLES.has(user.role);
  if (ASSIGNED_ESTIMATION_ROLES.has(user.role) && String(request.assigned_engineer_id || '') !== String(user.id || '')) {
    throw appError('Only the assigned estimation engineer can upload this quotation.', 403);
  }
  const allowedStatuses = new Set(['submitted', 'assigned', 'in_progress', 'revision_requested', 'revision_in_progress']);
  if (!allowedStatuses.has(request.status)) {
    throw appError('This estimation request is not ready for a quotation upload.', 409);
  }
  if (isEngineer && request.status === 'submitted') {
    throw appError('The Estimation Head must assign this enquiry before an engineer can upload a quotation.', 409);
  }

  const pdf = Buffer.isBuffer(pdfData) ? pdfData : Buffer.from(pdfData || '');
  if (!pdf.length) throw appError('Select a PDF file to upload.');
  if (pdf.length > 15 * 1024 * 1024) throw appError('The PDF must be 15 MB or smaller.', 413);
  if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw appError('The selected file is not a valid PDF.');
  const filename = uploadedPdfFilename(metadata.filename);
  const quoteValue = uploadedQuoteValue(metadata.quote_value);
  const enteredQuotationNumber = uploadedQuotationNumber(metadata.quotation_number);
  const remarks = text(metadata.remarks, 'Quotation remarks', 1000);
  const isRevision = ['revision_requested', 'revision_in_progress'].includes(request.status);
  const nextStatus = isEngineer
    ? (isRevision ? 'revision_submitted_for_review' : 'submitted_for_review')
    : (isRevision ? 'revision_in_progress' : 'in_progress');
  const savedQuotationNumber = enteredQuotationNumber;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingUpload = await client.query(
      `SELECT quotation_number, revision_number
       FROM estimation_quote_uploads
       WHERE estimation_request_id = $1
       FOR UPDATE`,
      [id],
    );
    let revisionNumber = Number(existingUpload.rows[0]?.revision_number || 0);
    if (request.status === 'revision_requested') {
      revisionNumber += 1;
    }
    await client.query(
      `INSERT INTO estimation_quote_uploads (
         estimation_request_id, quotation_number, revision_number, filename, mime_type, file_size, quote_value, pdf_data,
         uploaded_by_user_id, uploaded_by_name, remarks, uploaded_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'application/pdf', $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (estimation_request_id) DO UPDATE
       SET quotation_number = EXCLUDED.quotation_number,
           revision_number = EXCLUDED.revision_number,
           filename = EXCLUDED.filename,
           mime_type = EXCLUDED.mime_type,
           file_size = EXCLUDED.file_size,
           quote_value = EXCLUDED.quote_value,
           remarks = EXCLUDED.remarks,
           pdf_data = EXCLUDED.pdf_data,
           uploaded_by_user_id = EXCLUDED.uploaded_by_user_id,
           uploaded_by_name = EXCLUDED.uploaded_by_name,
           uploaded_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP`,
      [id, enteredQuotationNumber, revisionNumber, filename, pdf.length, quoteValue, pdf, user?.id || null, actorName(user), remarks],
    );
    await client.query(
      `UPDATE estimation_requests
       SET quotation_id = NULL,
           assigned_engineer_id = CASE WHEN $2 THEN assigned_engineer_id ELSE $3 END,
           assigned_engineer_name = CASE WHEN $2 THEN assigned_engineer_name ELSE $4 END,
           estimation_head_id = CASE WHEN $2 THEN estimation_head_id ELSE COALESCE(estimation_head_id, $3) END,
           estimation_head_name = CASE WHEN $2 THEN estimation_head_name ELSE COALESCE(estimation_head_name, $4) END,
           assigned_at = COALESCE(assigned_at, CURRENT_TIMESTAMP),
           engineer_started_at = COALESCE(engineer_started_at, CURRENT_TIMESTAMP),
           engineer_submitted_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE engineer_submitted_at END,
           status = $5,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [id, isEngineer, user?.id || null, actorName(user), nextStatus],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') throw appError('This quotation number already exists. Enter the number shown on this Estimation quotation.', 409);
    throw error;
  } finally {
    client.release();
  }

  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: `${actorName(user)} uploaded quotation ${savedQuotationNumber} with value ${quoteValue.toFixed(2)}${isEngineer ? ' for Estimation Head review' : ''}`,
  }, user);
  if (isEngineer) {
    const notification = {
      title: 'Quotation PDF ready for review',
      body: `${actorName(user)} uploaded quotation ${savedQuotationNumber} for ${request.company_name || `lead #${request.lead_id}`}.`,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    };
    if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, notification);
    else await notifyRole('estimation_head', notification);
  }
  return getRequest(id, user);
}

async function getUploadedRequestQuotationPdf(id, user) {
  await getVisibleRequest(id, user);
  await backfillUploadedQuotationNumbers();
  const result = await pool.query(
    `SELECT quotation_number, revision_number, filename, mime_type, file_size, quote_value, pdf_data
     FROM estimation_quote_uploads
     WHERE estimation_request_id = $1`,
    [id],
  );
  if (!result.rows[0]) throw appError('No uploaded quotation PDF was found.', 404);
  return result.rows[0];
}

async function sendUploadedRequestQuotation(id, user) {
  requireSales(user);
  const request = await getRequest(id, user);
  if (request.status !== 'returned_to_sales') {
    throw appError('Estimation must approve and return this quotation before it can be sent.', 409);
  }
  const uploaded = await getUploadedRequestQuotationPdf(id, user);
  await pool.query(
    `UPDATE estimation_requests
     SET status = 'sent_to_client', sent_to_client_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [id],
  );
  await pool.query(
    `UPDATE leads
     SET quotation = $1,
         lead_status = CASE WHEN lead_status IN ('Proposal Accepted', 'Lost') THEN lead_status ELSE 'Proposal Sent' END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [uploaded.quotation_number, request.lead_id],
  );
  await logLeadActivity(request.lead_id, {
    activity_type: 'email',
    content: `Quotation ${uploaded.quotation_number} marked as manually emailed to the client`,
    metadata: {
      estimation_request_id: request.id,
      recipient: request.contact_person_email || null,
      delivery_method: 'manual_email',
      marked_sent: true,
    },
  }, user);
  return getRequest(id, user);
}

async function createOrUpdateRequestQuotation(id, data, user) {
  requireEstimation(user);
  const request = await getRequest(id, user);
  const selfAssigningHead = request.status === 'submitted'
    && !request.assigned_engineer_id
    && isEstimationHead(user);
  if (ASSIGNED_ESTIMATION_ROLES.has(user.role) && String(request.assigned_engineer_id || '') !== String(user.id || '')) {
    throw appError('Only the assigned estimation engineer can prepare this quotation.', 403);
  }
  if (!selfAssigningHead && !['assigned', 'in_progress', 'revision_requested', 'revision_in_progress'].includes(request.status)) {
    throw appError('This estimation request is not ready for quotation preparation.');
  }

  const payload = { ...data, lead_id: request.lead_id };
  const startingSalesRevision = request.status === 'revision_requested'
    && request.revision_requested_by === 'sales'
    && Boolean(request.quotation_id);
  let quotation;
  if (startingSalesRevision) {
    const revisionNotes = request.revision_notes;
    const revision = await createQuotationRevision(request.quotation_id, {
      revision_reason: revisionNotes,
    }, user);
    quotation = await updateQuotation(revision.id, payload, user);
    if (!quotation) throw appError('The new revision quotation could not be prepared.', 409);
  } else if (request.quotation_id) {
    quotation = await updateQuotation(request.quotation_id, payload, user);
    if (!quotation) throw appError('Existing draft quotation is not editable.', 409);
  } else {
    quotation = await createQuotation(payload, user);
  }

  const updated = await pool.query(
    `UPDATE estimation_requests
     SET quotation_id = $1,
         assigned_engineer_id = COALESCE(assigned_engineer_id, $2),
         assigned_engineer_name = COALESCE(assigned_engineer_name, $3),
         estimation_head_id = CASE WHEN $5 THEN COALESCE(estimation_head_id, $2) ELSE estimation_head_id END,
         estimation_head_name = CASE WHEN $5 THEN COALESCE(estimation_head_name, $3) ELSE estimation_head_name END,
         assigned_at = CASE WHEN $5 THEN COALESCE(assigned_at, CURRENT_TIMESTAMP) ELSE assigned_at END,
         status = CASE WHEN status IN ('revision_requested', 'revision_in_progress') THEN 'revision_in_progress' ELSE 'in_progress' END,
         engineer_started_at = COALESCE(engineer_started_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $4
     RETURNING *`,
    [quotation.id, user?.id || null, actorName(user), id, selfAssigningHead],
  );
  await pool.query(
    `UPDATE quotations
     SET estimation_request_id = $1,
         prepared_by_user_id = $2,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $3`,
    [id, user?.id || null, quotation.id],
  );
  await pool.query('DELETE FROM estimation_quote_uploads WHERE estimation_request_id = $1', [id]);
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: startingSalesRevision
      ? `Revision quotation ${quotation.quotation_number} created by ${actorName(user)}`
      : selfAssigningHead
      ? `Estimation self-assigned to ${actorName(user)} and quotation ${quotation.quotation_number} prepared`
      : `Estimation quotation ${quotation.quotation_number} prepared by ${actorName(user)}`,
  }, user);
  return getRequest(updated.rows[0].id, user);
}

async function submitForReview(id, user) {
  requireEstimation(user);
  const request = await getRequest(id, user);
  if (!request.quotation_id && !request.uploaded_quote_id) throw appError('Prepare or upload a quotation before submitting it.');
  const isEngineer = ESTIMATION_CONTRIBUTOR_ROLES.has(user.role);
  if (ASSIGNED_ESTIMATION_ROLES.has(user.role) && String(request.assigned_engineer_id || '') !== String(user.id || '')) {
    throw appError('Only the assigned estimation engineer can submit this request.', 403);
  }
  if (!['in_progress', 'revision_in_progress'].includes(request.status)) {
    throw appError('Only estimation work in progress can be submitted.', 409);
  }
  if (request.quotation_id) {
    const masters = await getMasterSettings();
    const requiredTechnicalFields = (masters.technical_note_fields || [])
      .filter((field) => field.active !== false && field.required !== false);
    const technicalValues = new Map((Array.isArray(request.technical_notes_data) ? request.technical_notes_data : [])
      .map((item) => [String(item.code || '').toUpperCase(), String(item.value || '').trim()]));
    const missingTechnicalFields = requiredTechnicalFields.filter((field) => !technicalValues.get(String(field.code).toUpperCase()));
    if (missingTechnicalFields.length) {
      throw appError(`Complete required technical notes before submitting: ${missingTechnicalFields.map((field) => field.label).join(', ')}.`, 409);
    }
  }
  const isRevision = request.status === 'revision_in_progress';
  const nextStatus = isEngineer
    ? (isRevision ? 'revision_submitted_for_review' : 'submitted_for_review')
    : 'returned_to_sales';
  await pool.query(
    `UPDATE estimation_requests
     SET status = $2,
         engineer_submitted_at = CURRENT_TIMESTAMP,
         returned_to_sales_at = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE returned_to_sales_at END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [id, nextStatus, !isEngineer],
  );
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: isEngineer
      ? `Quotation ${requestQuotationNumber(request)} submitted to Estimation Head for review`
      : `Quotation ${requestQuotationNumber(request)} returned to ${request.requested_by_name || request.sales_owner_name || 'sales'}`,
  }, user);
  if (isEngineer) {
    const reviewNotification = {
      title: 'Quotation ready for review',
      body: `${actorName(user)} submitted ${requestQuotationNumber(request)} for ${request.company_name || `lead #${request.lead_id}`}.`,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    };
    if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, reviewNotification);
    else await notifyRole('estimation_head', reviewNotification);
  } else {
    const salesNotification = {
      title: 'Quotation ready for sales',
      body: `${actorName(user)} prepared ${requestQuotationNumber(request)} for ${request.company_name || `lead #${request.lead_id}`}.`,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    };
    if (request.requested_by_user_id) await notifyUserId(request.requested_by_user_id, salesNotification);
    else await createNotification({ name: request.requested_by_name || request.sales_owner_name }, salesNotification);
  }
  return getRequest(id, user);
}

async function requestRevision(id, data, user) {
  requireEstimationHead(user);
  const request = await getRequest(id, user);
  if (!['submitted_for_review', 'revision_submitted_for_review'].includes(request.status)) {
    throw appError('Revision can be requested only while the quotation is awaiting Estimation Head review.', 409);
  }
  const notes = text(data.notes || data.revision_notes, 'Revision notes', 2000, true);
  await pool.query(
    `UPDATE estimation_requests
     SET status = 'revision_requested',
         revision_notes = $1,
         review_notes = $1,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [notes, id],
  );
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: `Estimation head requested revision: ${notes}`,
  }, user);
  if (request.assigned_engineer_id) await notifyUserId(request.assigned_engineer_id, {
    title: 'Quotation revision requested',
    body: notes,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  });
  return getRequest(id, user);
}

async function approveRequest(id, data, user) {
  requireEstimationHead(user);
  const request = await getRequest(id, user);
  if (!request.quotation_id && !request.uploaded_quote_id) throw appError('Quotation is required before approval.');
  if (!['submitted_for_review', 'revision_submitted_for_review'].includes(request.status)) {
    throw appError('Only submitted estimation quotations can be approved.');
  }
  const notes = text(data.notes || data.review_notes, 'Review notes', 2000);
  await pool.query(
    `UPDATE estimation_requests
     SET status = 'returned_to_sales',
         review_notes = $1,
         estimation_head_id = COALESCE(estimation_head_id, $2),
         estimation_head_name = COALESCE(estimation_head_name, $3),
         head_approved_at = CURRENT_TIMESTAMP,
         returned_to_sales_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $4`,
    [notes, user?.id || null, actorName(user), id],
  );
  if (request.quotation_id) {
    await pool.query(
      `UPDATE quotations
       SET reviewed_by_user_id = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [user?.id || null, request.quotation_id],
    );
  }
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: `Estimation approved quotation ${requestQuotationNumber(request)} and returned it to sales`,
  }, user);
  if (request.sales_owner_id) await notifyUserId(request.sales_owner_id, {
    title: 'Quotation returned to sales',
    body: `Estimation approved ${requestQuotationNumber(request)} for ${request.company_name || `lead #${request.lead_id}`}.`,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  });
  else await createNotification({ name: request.sales_owner_name || request.requested_by_name }, {
    title: 'Quotation returned to sales',
    body: `Estimation approved ${requestQuotationNumber(request)} for ${request.company_name || `lead #${request.lead_id}`}.`,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  });
  return getRequest(id, user);
}

async function markQuotationSent(quotationId, user, db = pool) {
  const result = await db.query(
    `UPDATE estimation_requests
     SET status = 'sent_to_client',
         sent_to_client_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE quotation_id = $1
       AND status = 'returned_to_sales'
     RETURNING *`,
    [quotationId],
  );
  const request = result.rows[0] || null;
  if (request) {
    await db.query(
      `UPDATE quotations
       SET sent_by_user_id = $1
       WHERE id = $2`,
      [user?.id || null, quotationId],
    );
  }
  return request;
}


function jsonObject(value, field) {
  if (!value) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw appError(`${field} must be an object.`);
  return value;
}

async function requestSalesRevision(id, data, user) {
  requireSales(user);
  const request = await getRequest(id, user);
  if (request.status !== 'sent_to_client') throw appError('Only a quotation already sent to the client can be returned for revision.');
  const notes = text(data.notes || data.revision_notes, 'Revision notes', 2000, true);
  await pool.query(
    `UPDATE estimation_requests
     SET status = 'revision_requested_by_sales',
         revision_requested_by = 'sales',
         revision_notes = $1,
         review_notes = NULL,
         head_approved_at = NULL,
         returned_to_sales_at = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [notes, id],
  );
  await pool.query(
    `UPDATE leads
     SET lead_status = CASE
           WHEN lead_status IN ('Proposal Accepted', 'Lost', 'Dropped') THEN lead_status
           ELSE 'Negotiation'
         END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [request.lead_id],
  );
  await logLeadActivity(request.lead_id, {
    activity_type: 'system',
    content: `Sales requested quotation revision: ${notes}`,
  }, user);
  const reviewNotification = {
    title: 'Sales revision awaiting approval',
    body: notes,
    category: 'estimation',
    link_type: 'estimation_request',
    link_id: request.id,
  };
  if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, reviewNotification);
  else await notifyRole('estimation_head', reviewNotification);
  await notifyRole('estimation_manager', reviewNotification);
  return getRequest(id, user);
}

async function reviewSalesRevision(id, data, user) {
  requireEstimationAllocator(user);
  const decision = String(data?.decision || '').trim().toLowerCase();
  if (!['approve', 'reject'].includes(decision)) throw appError('Revision decision must be approve or reject.');
  const reviewNotes = text(data?.notes || data?.review_notes, decision === 'approve' ? 'Revision instructions' : 'Rejection reason', 2000, true);
  const client = await pool.connect();
  let request;
  let engineerId = null;
  let engineerName = null;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM estimation_requests WHERE id = $1 FOR UPDATE', [id]);
    request = await getRequest(id, user, client);
    if (request.status !== 'revision_requested_by_sales') {
      throw appError('This sales revision has already been reviewed.', 409);
    }
    if (decision === 'approve') {
      engineerId = Number(data?.engineer_id || request.assigned_engineer_id);
      if (!Number.isInteger(engineerId) || engineerId <= 0) throw appError('Select an estimation engineer for this revision.');
      if (user.permissions?.['estimation.assign']) await access.target(user, 'estimation.assign', engineerId, client);
      const engineer = await client.query(
        `SELECT id, first_name, last_name FROM users
         WHERE id = $1 AND is_active = TRUE AND role IN ('estimation_manager', 'estimation_engineer')`,
        [engineerId],
      );
      if (!engineer.rows[0]) throw appError('Select an active estimation manager or estimation engineer.', 404);
      engineerName = [engineer.rows[0].first_name, engineer.rows[0].last_name].filter(Boolean).join(' ');
      await client.query(
        `UPDATE estimation_requests
         SET status = 'revision_requested',
             assigned_engineer_id = $2,
             assigned_engineer_name = $3,
             assigned_at = CURRENT_TIMESTAMP,
             review_notes = $4,
             head_approved_at = CURRENT_TIMESTAMP,
             estimation_head_id = CASE WHEN $5 THEN COALESCE(estimation_head_id, $6) ELSE estimation_head_id END,
             estimation_head_name = CASE WHEN $5 THEN COALESCE(estimation_head_name, $7) ELSE estimation_head_name END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [id, engineerId, engineerName, reviewNotes, isEstimationHead(user), user?.id || null, actorName(user)],
      );
    } else {
      await client.query(
        `UPDATE estimation_requests
         SET status = 'sent_to_client',
             review_notes = $2,
             head_approved_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [id, reviewNotes],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await logLeadActivity(request.lead_id, {
    activity_type: decision === 'approve' ? 'approval' : 'system',
    content: decision === 'approve'
      ? `${actorName(user)} approved the sales revision and assigned it to ${engineerName}. Instructions: ${reviewNotes}`
      : `${actorName(user)} rejected the sales revision request: ${reviewNotes}`,
  }, user);
  if (decision === 'approve') {
    await notifyUserId(engineerId, {
      title: 'Quotation revision assigned',
      body: `${actorName(user)} approved the revision for ${request.company_name || `lead #${request.lead_id}`} and assigned it to you. Sales note: ${request.revision_notes || 'Not provided'}. Instructions: ${reviewNotes}`,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    });
  } else {
    const salesNotification = {
      title: 'Quotation revision rejected',
      body: reviewNotes,
      category: 'estimation',
      link_type: 'estimation_request',
      link_id: request.id,
    };
    if (request.requested_by_user_id) await notifyUserId(request.requested_by_user_id, salesNotification);
    else await createNotification({ name: request.requested_by_name || request.sales_owner_name }, salesNotification);
  }
  return getRequest(id, user);
}

async function markClientApproved(id, data, user) {
  requireSales(user);
  const request = await getRequest(id, user);
  if (!['sent_to_client', 'returned_to_sales'].includes(request.status)) throw appError('Quotation must be sent/ready before client approval.');
  const poNumber = text(data.po_number, 'PO number', 100);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE estimation_requests
       SET status = 'client_approved', client_decision = 'approved', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`, [id],
    );
    if (request.quotation_id) {
      await client.query(
        `UPDATE quotations
         SET status = 'Approved',
             customer_po_number = COALESCE($1, customer_po_number),
             order_confirmed_at = COALESCE(order_confirmed_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [poNumber, request.quotation_id],
      );
    }
    await client.query(
      `UPDATE leads SET lead_status = 'Proposal Accepted', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [request.lead_id],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await logLeadActivity(request.lead_id, { activity_type: 'system', content: `Client approved quotation${poNumber ? ` with PO ${poNumber}` : ''}` }, user);
  return getRequest(id, user);
}

async function discardRequest(id, data, user) {
  requireSales(user);
  const request = await getRequest(id, user);
  if (!['returned_to_sales', 'sent_to_client', 'client_approved'].includes(request.status)) {
    throw appError('Only a quotation returned to sales or sent to the client can be discarded.', 409);
  }
  const reason = text(data.reason, 'Discard reason', 2000, true);
  const settings = await getMasterSettings();
  const configuredReasons = Array.isArray(settings.loss_reasons) ? settings.loss_reasons : [];
  const configuredReason = configuredReasons.find((item) => String(item).trim().toLowerCase() === reason.toLowerCase());
  if (!configuredReason) throw appError('Select a loss reason configured in Masters.');
  await pool.query(
    `UPDATE estimation_requests SET status = 'discarded', client_decision = 'discarded', discard_reason = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
    [configuredReason, id],
  );
  await pool.query(`UPDATE leads SET lead_status = 'Lost', loss_reason = $2 WHERE id = $1`, [request.lead_id, configuredReason]);
  await logLeadActivity(request.lead_id, { activity_type: 'system', content: `Opportunity discarded: ${configuredReason}` }, user);
  return getRequest(id, user);
}

async function setEstimationWorkflowState(id, data, user) {
  if (!ESTIMATION_WORKFLOW_ROLES.has(user?.role)) {
    throw appError('Only sales or estimation users can update this workflow.', 403);
  }
  const action = String(data?.action || '').trim().toLowerCase();
  if (!['hold', 'resume', 'drop'].includes(action)) throw appError('Workflow action must be hold, resume, or drop.');
  const reason = action === 'resume' ? null : text(data?.reason, `${action === 'hold' ? 'Hold' : 'Drop'} reason`, 2000, true);
  const client = await pool.connect();
  let request;
  try {
    await client.query('BEGIN');
    request = await getRequest(id, user, client);
    if (ASSIGNED_ESTIMATION_ROLES.has(user?.role)
      && String(request.assigned_engineer_id || '') !== String(user?.id || '')) {
      throw appError('You can update workflow only for enquiries assigned to you.', 403);
    }
    const locked = await client.query(`SELECT * FROM estimation_requests WHERE id = $1 FOR UPDATE`, [id]);
    request = { ...request, ...locked.rows[0] };

    if (action === 'hold') {
      if (request.status === 'on_hold') throw appError('This estimation is already on hold.', 409);
      if (['dropped', 'discarded', 'cancelled'].includes(request.status)) throw appError('A closed estimation cannot be put on hold.', 409);
      await client.query(
        `UPDATE estimation_requests SET status_before_hold = status, status = 'on_hold', hold_reason = $2, held_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id, reason],
      );
      await client.query(
        `UPDATE leads SET status_before_hold = CASE WHEN lead_status = 'On Hold' THEN status_before_hold ELSE lead_status END,
          lead_status = 'On Hold', hold_reason = $2, held_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [request.lead_id, reason],
      );
    } else if (action === 'resume') {
      if (request.status !== 'on_hold') throw appError('Only an estimation on hold can be resumed.', 409);
      await client.query(
        `UPDATE estimation_requests SET status = COALESCE(NULLIF(status_before_hold, ''), 'submitted'), status_before_hold = NULL, hold_reason = NULL, held_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id],
      );
      await client.query(
        `UPDATE leads SET lead_status = COALESCE(NULLIF(status_before_hold, ''), 'Qualified'), status_before_hold = NULL, hold_reason = NULL, held_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND lead_status = 'On Hold'`,
        [request.lead_id],
      );
    } else {
      if (request.status === 'dropped') throw appError('This estimation is already dropped.', 409);
      await client.query(
        `UPDATE estimation_requests SET status = 'dropped', drop_reason = $2, dropped_at = CURRENT_TIMESTAMP, status_before_hold = NULL, hold_reason = NULL, held_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id, reason],
      );
      await client.query(
        `UPDATE leads SET lead_status = 'Dropped', drop_reason = $2, dropped_at = CURRENT_TIMESTAMP, status_before_hold = NULL, hold_reason = NULL, held_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [request.lead_id, reason],
      );
    }

    const label = action === 'hold' ? `Estimation put on hold. Reason: ${reason}`
      : action === 'drop' ? `Estimation dropped. Reason: ${reason}` : 'Estimation resumed from hold.';
    await logLeadActivity(request.lead_id, { activity_type: 'system', content: label, metadata: { event: `estimation_${action}`, estimation_request_id: Number(id), reason } }, user, client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return getRequest(id, user);
}

async function deleteEstimationRequest(id, user) {
  requireEstimationDeletion(user);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT er.id, er.lead_id, er.quotation_id, er.status, l.company_name,
              q.quotation_number
       FROM estimation_requests er
       JOIN leads l ON l.id = er.lead_id
       LEFT JOIN quotations q ON q.id = er.quotation_id
       WHERE er.id = $1
       ${user.permissions?.['estimation.read'] ? `AND $2::bigint IS NOT NULL AND ${estimationFilter(user, '$2')}` : ''}
       FOR UPDATE OF er`,
      user.permissions?.['estimation.read'] ? [id, user.id] : [id],
    );
    const request = result.rows[0];
    if (!request) throw appError('Estimation request not found.', 404);
    if (request.status !== 'dropped') {
      throw appError('Drop the estimation before deleting it permanently.', 409);
    }

    const dependencies = await client.query(
      `SELECT
         EXISTS (SELECT 1 FROM po_closure_sheets WHERE estimation_request_id = $1) AS has_frontsheet,
         EXISTS (
           SELECT 1 FROM crm_erp_handovers
           WHERE lead_id = $2 OR ($3::int IS NOT NULL AND quotation_id = $3)
         ) AS has_handover,
         EXISTS (
           SELECT 1 FROM projects
           WHERE lead_id = $2 OR ($3::int IS NOT NULL AND quotation_id = $3)
         ) AS has_project,
         EXISTS (
           SELECT 1 FROM negotiations
           WHERE $3::int IS NOT NULL AND quotation_id = $3
         ) AS has_negotiation,
         EXISTS (
           SELECT 1 FROM estimation_requests
           WHERE quotation_id = $3 AND id <> $1
         ) AS quotation_shared`,
      [id, request.lead_id, request.quotation_id],
    );
    const linked = dependencies.rows[0];
    if (linked.has_frontsheet || linked.has_handover || linked.has_project) {
      throw appError('This estimation cannot be deleted because it is already connected to a Frontsheet, ERP handover, or project.', 409);
    }
    if (linked.has_negotiation) {
      throw appError('This estimation cannot be deleted because its quotation has negotiation history.', 409);
    }
    if (linked.quotation_shared) {
      throw appError('This estimation cannot be deleted because its quotation is connected to another estimation request.', 409);
    }

    await logLeadActivity(request.lead_id, {
      activity_type: 'system',
      content: `Dropped estimation #${request.id} permanently deleted by ${actorName(user)}.`,
      metadata: {
        event: 'estimation_deleted',
        estimation_request_id: Number(request.id),
        quotation_id: request.quotation_id ? Number(request.quotation_id) : null,
      },
    }, user, client);
    await client.query(
      `DELETE FROM user_notifications
       WHERE link_type = 'estimation_request' AND link_id = $1`,
      [id],
    );
    await client.query('DELETE FROM estimation_quote_uploads WHERE estimation_request_id = $1', [id]);
    await client.query('DELETE FROM estimation_requests WHERE id = $1', [id]);
    if (request.quotation_id) {
      await client.query('DELETE FROM quotations WHERE id = $1', [request.quotation_id]);
      await client.query(
        `UPDATE leads SET quotation = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND quotation = $2`,
        [request.lead_id, request.quotation_number],
      );
    }
    await client.query('COMMIT');
    return {
      id: Number(request.id),
      lead_id: Number(request.lead_id),
      quotation_id: request.quotation_id ? Number(request.quotation_id) : null,
      deleted: true,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function poSalesData(input, request) {
  const data = { ...jsonObject(input, 'PO sales data') };
  if (data.format_version === 2 || request.po_sales_data?.format_version === 2) return standardSales(data, request);
  if (data.commissioning_support === 'No') data.commissioning_support_rs = '';
  // Older frontsheets stored just an amount.
  if (data.transportation_scope == null) return data;
  if (!['', 'Customer Scope', 'Vivid Scope'].includes(data.transportation_scope)) {
    throw appError('Invalid transportation scope.');
  }
  if (data.transportation_scope !== 'Vivid Scope') {
    data.transportation = '';
  } else if (data.transportation != null && data.transportation !== ''
    && !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(String(data.transportation))) {
    throw appError('Enter a non-negative transportation amount with up to two decimal places.');
  }
  return data;
}

async function deleteFrontsheet(id, sheetId, user) {
  if (!isEstimationHead(user)) throw appError('Only Admin or the Estimation Head can delete a frontsheet.', 403);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await getRequest(id, user, client);
    requireFrontsheet(request);
    const held = request.status === 'on_hold';
    const stage = held ? request.status_before_hold : request.status;
    if (!request.po_closure_sheet_id || String(request.po_closure_sheet_id) !== String(sheetId)
      || !stage?.startsWith('po_')) throw appError('This frontsheet is no longer available. Refresh and try again.', 409);

    const locked = await client.query(
      `SELECT pcs.sales_data->>'po_number' AS po_number
       FROM estimation_requests er JOIN po_closure_sheets pcs ON pcs.id = er.po_closure_sheet_id
       WHERE er.id = $1 AND pcs.id = $2 AND pcs.estimation_request_id = er.id
         AND er.status = $3 AND er.status_before_hold IS NOT DISTINCT FROM $4
       FOR UPDATE OF er, pcs`, [id, sheetId, request.status, request.status_before_hold]);
    if (!locked.rows.length) throw appError('The frontsheet changed. Refresh and try again.', 409);
    const linked = await client.query(
      `SELECT EXISTS (SELECT 1 FROM crm_erp_handovers WHERE lead_id = $1 OR quotation_id = $2)
           OR EXISTS (SELECT 1 FROM projects WHERE lead_id = $1 OR quotation_id = $2) AS blocked`,
      [request.lead_id, request.quotation_id]);
    if (linked.rows[0].blocked) throw appError('This frontsheet is linked to an ERP handover or project and cannot be deleted.', 409);

    // Preserve the commercial approval and any active hold so Sales can regenerate the sheet.
    await client.query(
      `UPDATE estimation_requests SET po_closure_sheet_id = NULL,
          status = CASE WHEN status = 'on_hold' THEN 'on_hold' ELSE 'client_approved' END,
          status_before_hold = CASE WHEN status = 'on_hold' THEN 'client_approved' ELSE NULL END,
          updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
    await client.query('DELETE FROM po_closure_sheets WHERE id = $1', [sheetId]);
    const activity = await logLeadActivity(request.lead_id, {
      activity_type: 'system',
      content: `Deleted frontsheet ${locked.rows[0].po_number || '#' + sheetId}.`,
      metadata: { event: 'frontsheet_deleted', sheet_id: Number(sheetId), estimation_request_id: request.id, previous_status: stage },
    }, user, client);
    if (!activity) throw appError('Unable to record frontsheet deletion.', 500);
    await client.query('COMMIT');
    return { deleted: true };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function upsertPoSheet(id, user, salesData = {}) {
  requireSales(user);
  const request = await getRequest(id, user);
  if (!['sent_to_client', 'client_approved'].includes(request.status)) {
    throw appError('PO can be generated only after the quotation is sent to the client.');
  }
  if (!request.quotation_id && !request.uploaded_quote_id) throw appError('Quotation is required before PO generation.');
  const data = poSalesData(salesData, request);
  const poNumber = text(data.po_number || data.po_ref || autoPoNumber(request), 'PO number', 100, true);
  data.po_number = poNumber;
  data.po_date = data.po_date || new Date().toISOString().slice(0, 10);
  const client = await pool.connect();
  let sheet;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO po_closure_sheets (
         estimation_request_id, lead_id, quotation_id, customer_id, status, sales_data,
         sales_submitted_by_user_id, sales_submitted_by_name, sales_submitted_at
       ) VALUES ($1, $2, $3, $4, 'submitted_to_estimation', $5, $6, $7, CURRENT_TIMESTAMP)
       ON CONFLICT (estimation_request_id) DO UPDATE
       SET sales_data = EXCLUDED.sales_data,
           status = 'submitted_to_estimation',
           sales_submitted_by_user_id = EXCLUDED.sales_submitted_by_user_id,
           sales_submitted_by_name = EXCLUDED.sales_submitted_by_name,
           sales_submitted_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [id, request.lead_id, request.quotation_id, request.customer_id, JSON.stringify(data), user?.id || null, actorName(user)],
    );
    sheet = result.rows[0];
    if (request.quotation_id) {
      await client.query(
        `UPDATE quotations
         SET customer_po_number = COALESCE($1, customer_po_number),
             customer_po_date = COALESCE($2::date, customer_po_date),
             status = 'Approved',
             order_confirmed_at = COALESCE(order_confirmed_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [poNumber, data.po_date || null, request.quotation_id],
      );
    }
    await client.query(
      `UPDATE estimation_requests
       SET status = 'po_submitted_to_estimation',
           client_decision = 'approved',
           po_closure_sheet_id = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [sheet.id, id],
    );
    await client.query(
      `UPDATE leads SET lead_status = 'Proposal Accepted', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [request.lead_id],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const frontSheetNotification = { title: 'Frontsheet submitted', body: `${actorName(user)} submitted a Frontsheet for finalization.`, category: 'po', link_type: 'estimation_request', link_id: id };
  if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, frontSheetNotification);
  else await notifyRole('estimation_head', frontSheetNotification);
  await logLeadActivity(request.lead_id, { activity_type: 'system', content: 'PO closure sheet submitted to estimation' }, user);
  return sheet;
}

function approvalDisplayName(value) {
  if (typeof value !== 'string') throw appError('Estimation head name must be text.');
  return text(value, 'Estimation head name', 255, true);
}

// Correct the printed name without reopening the order or replacing the signer.
async function correctHeadName(request, payload, user) {
  if (request.status !== 'po_approved_by_estimation_head') throw appError('Only finalized frontsheets can be corrected.', 409);
  const next = approvalDisplayName(payload.hod_approval);
  const previous = request.po_estimation_data?.hod_approval || request.po_head_approved_by_name || '';
  if (previous !== payload.previous) throw appError('The approval name changed. Refresh and try again.', 409);
  if (previous === next) throw appError('Enter a different approval name.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE po_closure_sheets
       SET estimation_data = jsonb_set(estimation_data, '{hod_approval}', to_jsonb($1::text)),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'approved_by_estimation_head'
         AND COALESCE(NULLIF(estimation_data->>'hod_approval', ''), head_approved_by_name, '') = $3
       RETURNING *`, [next, request.po_closure_sheet_id, previous]);
    if (!result.rows.length) throw appError('The frontsheet changed. Refresh and try again.', 409);
    const activity = await logLeadActivity(request.lead_id, {
      activity_type: 'system',
      content: `Frontsheet Estimation Head Approval name changed from "${previous}" to "${next}".`,
      metadata: { event: 'frontsheet_head_name_corrected', sheet_id: request.po_closure_sheet_id, previous, next },
    }, user, client);
    if (!activity) throw appError('Unable to record the approval name correction.', 500);
    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function savePoEstimation(id, data, user) {
  requireEstimationHead(user);
  const request = await getRequest(id, user);
  requireFrontsheet(request);
  if (!request.po_closure_sheet_id) throw appError('Sales must submit PO sheet first.');
  if (data?.workflow_action === 'correct_head_name') return correctHeadName(request, data, user);
  if (request.status !== 'po_submitted_to_estimation') throw appError('Frontsheet can be finalized only after Sales submits it to Estimation.');

  const payload = jsonObject(data, 'Frontsheet data');
  const values = { ...jsonObject(payload.estimation_data || payload, 'PO estimation data') };
  const revisedSalesData = payload.sales_data ? poSalesData(payload.sales_data, request) : null;
  const sales = revisedSalesData || request.po_sales_data;
  if (sales?.format_version === 2) Object.assign(values, standardEstimation(values, sales));
  const workflowAction = payload.workflow_action === 'request_approval' ? 'request_approval' : 'finalize';
  if (values.estimator_name != null && typeof values.estimator_name !== 'string') {
    throw appError('Estimation engineer name must be text.');
  }
  values.estimator_name = text(values.estimator_name, 'Estimation engineer name', 255, workflowAction === 'request_approval')
    || request.po_estimation_data?.estimator_name || request.assigned_engineer_name || '';
  values.finalized_by = values.finalized_by || request.po_sales_submitted_by_name || request.sales_owner_name || actorName(user);
  values.hod_approval = values.hod_approval === undefined
    ? request.po_estimation_data?.hod_approval || request.po_head_approved_by_name || actorName(user)
    : approvalDisplayName(values.hod_approval);
  delete values.workflow_action;

  if (workflowAction === 'finalize' && request.po_approval_required && request.po_md_approval_status !== 'approved') {
    throw appError('Admin approval is required before this Frontsheet can be finalized.', 409);
  }

  const client = await pool.connect();
  let sheet;
  try {
    await client.query('BEGIN');
    const result = workflowAction === 'request_approval'
      ? await client.query(
        `UPDATE po_closure_sheets
         SET sales_data = COALESCE($1::jsonb, sales_data),
             estimation_data = $2,
             status = 'submitted_to_head',
             estimation_filled_by_user_id = $3,
             estimation_filled_by_name = $4,
             estimation_filled_at = CURRENT_TIMESTAMP,
             head_approved_by_user_id = $3,
             head_approved_by_name = $4,
             head_approved_at = CURRENT_TIMESTAMP,
             approval_required = TRUE,
             approval_requested_by_user_id = $3,
             approval_requested_by_name = $4,
             approval_requested_at = CURRENT_TIMESTAMP,
             md_approval_status = 'pending',
             md_decided_by_user_id = NULL,
             md_decided_by_name = NULL,
             md_decided_at = NULL,
             md_decision_comments = NULL,
             order_finalized_by_user_id = NULL,
             order_finalized_by_name = NULL,
             order_finalized_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 RETURNING *`,
        [revisedSalesData ? JSON.stringify(revisedSalesData) : null, JSON.stringify(values), user?.id || null, actorName(user), request.po_closure_sheet_id],
      )
      : await client.query(
        `UPDATE po_closure_sheets
         SET sales_data = COALESCE($1::jsonb, sales_data),
             estimation_data = $2,
             status = 'approved_by_estimation_head',
             estimation_filled_by_user_id = $3,
             estimation_filled_by_name = $4,
             estimation_filled_at = COALESCE(estimation_filled_at, CURRENT_TIMESTAMP),
             head_approved_by_user_id = COALESCE(head_approved_by_user_id, $3),
             head_approved_by_name = COALESCE(head_approved_by_name, $4),
             head_approved_at = COALESCE(head_approved_at, CURRENT_TIMESTAMP),
             md_approval_status = CASE WHEN approval_required THEN md_approval_status ELSE 'not_required' END,
             md_decided_by_name = CASE WHEN approval_required THEN md_decided_by_name ELSE COALESCE(NULLIF($6, ''), 'Not required') END,
             md_decided_at = CASE WHEN approval_required THEN md_decided_at ELSE CURRENT_TIMESTAMP END,
             order_finalized_by_user_id = $3,
             order_finalized_by_name = $7,
             order_finalized_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 RETURNING *`,
        [revisedSalesData ? JSON.stringify(revisedSalesData) : null, JSON.stringify(values), user?.id || null, actorName(user), request.po_closure_sheet_id, values.md_approval || '', values.finalized_by],
      );
    sheet = result.rows[0];
    if (revisedSalesData && request.quotation_id) {
      await client.query(
        `UPDATE quotations
         SET customer_po_number = COALESCE($1, customer_po_number),
             customer_po_date = COALESCE($2::date, customer_po_date),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [revisedSalesData.po_number || null, revisedSalesData.po_date || null, request.quotation_id],
      );
    }
    await client.query(`UPDATE estimation_requests SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id, workflowAction === 'request_approval' ? 'po_submitted_to_head' : 'po_approved_by_estimation_head']);
    await logLeadActivity(request.lead_id, {
      activity_type: 'system',
      content: workflowAction === 'request_approval'
        ? `Frontsheet sent for Admin approval by Estimation Head ${actorName(user)}`
        : `Frontsheet finalized by Estimation Head ${actorName(user)}`,
    }, user, client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (workflowAction === 'request_approval') {
    await notifyRole('admin', { title: 'Frontsheet approval requested', body: `${actorName(user)} sent a Frontsheet for your approval.`, category: 'po', link_type: 'estimation_request', link_id: id });
  } else if (request.sales_owner_id) {
    await notifyUserId(request.sales_owner_id, { title: 'Frontsheet finalized', body: `${actorName(user)} finalized the Frontsheet.`, category: 'po', link_type: 'estimation_request', link_id: id });
  }
  return sheet;
}

async function approvePoSheet(id, user) {
  requireAdmin(user);
  const request = await getRequest(id, user);
  if (!request.po_closure_sheet_id) throw appError('PO sheet not found.');
  if (request.status !== 'po_submitted_to_head') throw appError('This Frontsheet is not awaiting Admin approval.');
  const sheetCheck = await pool.query(`SELECT status, estimation_data, md_approval_status FROM po_closure_sheets WHERE id = $1`, [request.po_closure_sheet_id]);
  const sheet = sheetCheck.rows[0];
  if (!sheet || sheet.status !== 'submitted_to_head' || sheet.md_approval_status !== 'pending' || !sheet.estimation_data || !Object.keys(sheet.estimation_data).length) {
    throw appError('This Frontsheet does not have a pending approval request.');
  }
  const result = await pool.query(
    `UPDATE po_closure_sheets
     SET status = 'submitted_to_estimation',
         md_approval_status = 'approved',
         md_decided_by_user_id = $1,
         md_decided_by_name = $2,
         md_decided_at = CURRENT_TIMESTAMP,
         md_decision_comments = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $3 RETURNING *`,
    [user?.id || null, actorName(user), request.po_closure_sheet_id],
  );
  await pool.query(`UPDATE estimation_requests SET status = 'po_submitted_to_estimation', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
  if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, { title: 'Frontsheet approved', body: `${actorName(user)} approved the Frontsheet. It is ready for finalization.`, category: 'po', link_type: 'estimation_request', link_id: id });
  else await notifyRole('estimation_head', { title: 'Frontsheet approved', body: `${actorName(user)} approved the Frontsheet. It is ready for finalization.`, category: 'po', link_type: 'estimation_request', link_id: id });
  await logLeadActivity(request.lead_id, { activity_type: 'system', content: `Frontsheet approved by Admin ${actorName(user)} and returned to Estimation` }, user);
  return result.rows[0];
}

async function declinePoSheet(id, data, user) {
  requireAdmin(user);
  const request = await getRequest(id, user);
  if (!request.po_closure_sheet_id) throw appError('Frontsheet not found.');
  if (request.status !== 'po_submitted_to_head') throw appError('This Frontsheet is not awaiting Admin approval.');
  const comments = text(data?.comments || data?.reason, 'Decline reason', 2000, true);
  const result = await pool.query(
    `UPDATE po_closure_sheets
     SET status = 'changes_requested',
         md_approval_status = 'declined',
         md_decided_by_user_id = $1,
         md_decided_by_name = $2,
         md_decided_at = CURRENT_TIMESTAMP,
         md_decision_comments = $3,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $4 AND md_approval_status = 'pending'
     RETURNING *`,
    [user?.id || null, actorName(user), comments, request.po_closure_sheet_id],
  );
  if (!result.rows[0]) throw appError('This Frontsheet approval request is no longer pending.', 409);
  await pool.query(`UPDATE estimation_requests SET status = 'po_submitted_to_estimation', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
  const notification = { title: 'Frontsheet approval declined', body: `${actorName(user)} declined the Frontsheet: ${comments}`, category: 'po', link_type: 'estimation_request', link_id: id };
  if (request.estimation_head_id) await notifyUserId(request.estimation_head_id, notification);
  else await notifyRole('estimation_head', notification);
  await logLeadActivity(request.lead_id, { activity_type: 'system', content: `Frontsheet declined by Admin ${actorName(user)}: ${comments}` }, user);
  return result.rows[0];
}

async function getPoSheet(id, user) {
  const request = await getRequest(id, user);
  requireFrontsheet(request);
  if (!request.po_closure_sheet_id) throw appError('PO sheet not found.', 404);
  const result = await pool.query(`SELECT * FROM po_closure_sheets WHERE id = $1`, [request.po_closure_sheet_id]);
  return scopePoSheetForUser(result.rows[0], user);
}

function pdfText(value, fallback = '') {
  return String(value ?? fallback ?? '')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u20b9/g, 'Rs. ')
    .replace(/\s+/g, ' ')
    .trim();
}

function poDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return pdfText(value, '-');
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).format(date);
}

function poDateTime(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return pdfText(value, '-');
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  }).format(date).replace(',', '');
}

function poAmount(value, fallback = '-') {
  const raw = pdfText(value);
  if (!raw) return fallback;
  if (/^(?:na|n\/a|-|customer scope|vivid scope)$/i.test(raw)) return raw;
  const numeric = Number(raw.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(numeric) ? `Rs. ${numeric.toLocaleString('en-IN')}` : raw;
}

function poPercent(value, fallback = '-') {
  const raw = pdfText(value);
  if (!raw) return fallback;
  return raw.endsWith('%') ? raw : `${raw}%`;
}

function poUnit(value, unit, fallback = '') {
  const raw = pdfText(value);
  if (!raw) return fallback;
  return /^\d+(?:\.\d+)?$/.test(raw) ? `${raw} ${unit}` : raw;
}

function safePdfFilename(value) {
  return pdfText(value, 'PO').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'PO';
}

function frontsheetContacts(request, sales = {}) {
  const primary = request.contact_person_name?.trim() || '';
  const phoneEmail = [request.contact_person_phone, request.contact_person_email]
    .map((value) => String(value ?? '').trim()).filter(Boolean).join(' / ');
  const commercial = sales.comm_contact?.trim();
  // Older sheets copied the primary name into both contact fields.
  return {
    tech_contact: sales.tech_contact?.trim() || primary,
    comm_contact: commercial && commercial !== primary ? commercial : phoneEmail,
  };
}

async function buildPoFrontSheetPdf(request, sheet, options = {}) {
  const sales = sheet.sales_data || {};
  const est = sheet.estimation_data || {};
  const pdfDoc = await PDFDocument.create();
  // The approved Neosol front sheet is US Letter portrait (612 x 792 pt).
  let page = pdfDoc.addPage([612, 792]);
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const configuredHeaderPath = options.headerImagePath || process.env.FRONT_SHEET_HEADER_PATH;
  const headerImagePaths = configuredHeaderPath
    ? [configuredHeaderPath]
    : [
      path.join(__dirname, '../public/Pasted image.png'),
      path.join(__dirname, '../../VIVID_FRONTEND/public/Pasted image.png'),
      path.join(__dirname, '../public/base_image.png'),
    ];
  let frontSheetHeader = null;
  for (const headerImagePath of headerImagePaths) {
    try {
      frontSheetHeader = await pdfDoc.embedPng(fs.readFileSync(headerImagePath));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const black = rgb(0, 0, 0);
  const white = rgb(1, 1, 1);
  const salesFill = rgb(0.94, 0.93, 0.88);
  const salesBand = rgb(0.76, 0.85, 0.95);
  const estimationFill = rgb(0.86, 0.94, 0.96);
  const left = 40;
  const tableWidth = 532;
  let cursor = 770;

  const wrap = (value, font, size, maxWidth) => {
    const normalized = pdfText(value);
    if (!normalized) return [];
    const words = normalized.split(' ');
    const lines = [];
    let current = '';
    words.forEach((word) => {
      const candidate = current ? `${current} ${word}` : word;
      if (!current || font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
    });
    if (current) lines.push(current);
    return lines;
  };

  const cell = (value, x, top, width, height, options = {}) => {
    const {
      fill = white,
      font = regular,
      size = 6,
      align = 'left',
      padding = 2,
      border = true,
    } = options;
    page.drawRectangle({
      x,
      y: top - height,
      width,
      height,
      color: fill,
      borderColor: border ? black : fill,
      borderWidth: border ? 0.35 : 0,
    });
    const availableWidth = Math.max(1, width - (padding * 2));
    const lineHeight = size + 0.7;
    const maxLines = Math.max(1, Math.floor((height - 2) / lineHeight));
    const lines = wrap(value, font, size, availableWidth).slice(0, maxLines);
    if (lines.length === maxLines && wrap(value, font, size, availableWidth).length > maxLines) {
      let last = lines[maxLines - 1];
      while (last && font.widthOfTextAtSize(`${last}...`, size) > availableWidth) last = last.slice(0, -1);
      lines[maxLines - 1] = `${last}...`;
    }
    const blockHeight = lines.length * lineHeight;
    let textY = top - ((height - blockHeight) / 2) - size;
    lines.forEach((line) => {
      const textWidth = font.widthOfTextAtSize(line, size);
      const textX = align === 'center'
        ? x + Math.max(padding, (width - textWidth) / 2)
        : align === 'right'
          ? x + width - padding - textWidth
          : x + padding;
      page.drawText(line, { x: textX, y: textY, size, font, color: black });
      textY -= lineHeight;
    });
  };

  const row = (values, widths, height, options = []) => {
    let x = left;
    values.forEach((value, index) => {
      cell(value, x, cursor, widths[index], height, options[index] || {});
      x += widths[index];
    });
    cursor -= height;
  };

  const band = (value, height, fill, size = 7.2) => {
    cell(value, left, cursor, tableWidth, height, { fill, font: bold, size, align: 'center' });
    cursor -= height;
  };

  // Branded heading supplied for the approved front-sheet format. The text
  // fallback also keeps downloads working in backend-only deployments.
  page.drawRectangle({ x: left, y: cursor - 62, width: tableWidth, height: 62, color: white, borderColor: black, borderWidth: 0.35 });
  if (frontSheetHeader) {
    const headerRatio = frontSheetHeader.width / frontSheetHeader.height;
    if (headerRatio >= 4) {
      page.drawImage(frontSheetHeader, { x: left, y: cursor - 62, width: tableWidth, height: 62 });
    } else {
      // The backend stationery is a full-page image. Crop its branded top edge
      // into the frontsheet header so backend-only deployments retain branding.
      const scaledHeight = tableWidth * (frontSheetHeader.height / frontSheetHeader.width);
      const sourceTopOffset = 20 * (tableWidth / frontSheetHeader.width);
      page.pushOperators(
        pushGraphicsState(),
        rectangle(left, cursor - 62, tableWidth, 62),
        clip(),
        endPath(),
      );
      page.drawImage(frontSheetHeader, {
        x: left,
        y: cursor + sourceTopOffset - scaledHeight,
        width: tableWidth,
        height: scaledHeight,
      });
      page.pushOperators(popGraphicsState());
    }
  } else {
    page.drawText('VIVID', { x: left + 18, y: cursor - 39, size: 26, font: bold, color: rgb(0.06, 0.32, 0.55) });
    page.drawText('ELECTROMECH LIMITED', { x: left + 118, y: cursor - 31, size: 13, font: bold, color: black });
    page.drawText('PROJECT COMMERCIAL CLOSURE', { x: left + 118, y: cursor - 47, size: 8, font: regular, color: black });
  }
  cursor -= 62;

  if (sales.format_version === 2) {
    const schema = require('./frontsheetRows.json');
    const system = rgb(1, .95, .8);
    const salesInput = rgb(.87, .92, .97);
    const estimateInput = rgb(.99, .89, .93);
    const approval = rgb(1, .89, .84);
    const header = rgb(.9, .93, .97);
    const columns = [23, 130, 159, 108, 112];
    const heading = { font: bold, size: 7, fill: header };
    const printRow = (values, widths, styles) => {
      const height = Math.max(18, ...values.map((value, i) => {
        const style = styles[i] || {};
        const size = style.size || 7;
        return 6 + wrap(value, style.font || regular, size, widths[i] - 4).length * (size + .7);
      }));
      if (cursor - height < 28) {
        page = pdfDoc.addPage([612, 792]);
        cursor = 760;
        band('FRONT SHEET   /   ' + sales.po_number, 20, header, 9);
      }
      row(values, widths, height, styles.map(style => ({ size: 7, ...style })));
    };
    const format = (field, data) => {
      if (!field) return '';
      const value = data[field.key];
      if (value == null || value === '') return '-';
      if (field.type === 'date') return poDate(value);
      if (field.type === 'amount') return poAmount(value);
      if (field.type === 'percent') return poPercent(value);
      return value;
    };
    band('PROJECT COMMERCIAL CLOSURE - FRONT SHEET', 22, white, 10);
    row(['System generated', 'Sales input', 'Estimation input', 'Approval'], [133, 133, 133, 133], 16,
      [system, salesInput, estimateInput, approval].map(fill => ({ fill, font: bold, size: 7, align: 'center' })));
    band('PROJECT & ORDER DETAILS', 19, salesBand, 8);
    for (const item of schema.filter(item => item.row <= 20)) {
      const field = item.fields[0];
      printRow([item.label, format(field, sales)], [205, 327], [heading, { fill: field.auto ? system : salesInput }]);
    }
    const sections = [
      [24, 34, 'PAYMENT TERMS & BANK GUARANTEES', '% / Scope', 'Amount / Duration'],
      [38, 47, 'DELIVERY, SITE SCOPE & COMMERCIAL TERMS', 'Scope / Type', 'Agreed value'],
      [51, 61, 'ESTIMATION & COMMERCIAL SUMMARY', 'Scope / Rate', 'Amount (Rs.)'],
      [65, 68, 'SWITCHGEAR MAKE & MATERIAL RATES', 'Reference rate', 'Actual rate'],
    ];
    for (const [from, to, title, scope, amount] of sections) {
      if (from === 38 || cursor < 110) {
        page = pdfDoc.addPage([612, 792]);
        cursor = 760;
        band('FRONT SHEET   /   ' + sales.po_number, 20, header, 9);
      }
      band(title, 20, salesBand, 8);
      if (from === 51) printRow(['Estimation engineer', est.estimator_name || '-'], [153, 379], [heading, { fill: estimateInput }]);
      printRow(['Sr.', 'Description', from === 65 ? 'Material / Make' : 'Guideline', scope, amount], columns, Array(5).fill(heading));
      const data = from >= 51 ? est : sales;
      for (const item of schema.filter(item => item.row >= from && item.row <= to)) {
        const [first, second] = item.fields;
        const style = field => ({ fill: !field ? white : field.auto ? system : from >= 51 ? estimateInput : salesInput });
        if (item.row === 47) {
          printRow([item.sr, item.label, sales.special_note || '-'], [23, 130, 379], [{}, { font: bold }, style(first)]);
          continue;
        }
        const guide = item.row === 61 ? (est.finance_charges == null || est.finance_charges === ''
          ? 'Target margin, confirm finance charges' : 'Target margin, finance charges recorded') : item.guide;
        const cells = [item.sr, item.label, guide, item.reference || format(first, data)];
        const styles = [{}, { font: bold }, {}, style(first)];
        if (second) {
          cells.push(format(second, data));
          styles.push(style(second));
        }
        printRow(cells, second ? columns : [23, 130, 159, 220], styles);
      }
    }
    if (cursor < 130) {
      page = pdfDoc.addPage([612, 792]);
      cursor = 760;
    }
    band('APPROVALS', 20, salesBand, 8);
    const widths = [23, 130, 159, 108, 112];
    printRow(['Sr.', 'Responsibility', 'Name', 'Date', 'Signature'], widths, Array(5).fill(heading));
    const approved = sheet.md_approval_status === 'approved';
    const approvals = [
      ['Order finalized by', est.finalized_by || sheet.sales_submitted_by_name, sheet.order_finalized_at],
      ['Estimation Head approval', est.hod_approval || sheet.head_approved_by_name, sheet.head_approved_at],
      ['MD approval', approved ? sheet.md_decided_by_name : 'Mr. Sameer Attavar', approved && sheet.md_decided_at],
    ];
    approvals.forEach(([label, name, at], i) => printRow([String(i + 1), label, name || '-', at ? poDateTime(at) : '-',
      at ? 'Recorded' : i === 2 && !sheet.approval_required ? 'Not requested' : 'Pending'], widths,
      [{}, { font: bold }, { fill: approval }, { fill: approval }, { fill: approval }]));
    return pdfDoc.save();
  }

  const documentDate = poDate(sales.po_date || sheet.updated_at);
  row(
    ['PROJECT COMMERCIAL CLOSURE FORMAT - FRONT SHEET', 'DATE :-', documentDate],
    [390, 70, 72],
    14,
    [{ font: bold, size: 7.2, align: 'center' }, { font: bold, size: 6.5, align: 'right' }, { font: bold, size: 6.5, align: 'right', fill: salesFill }],
  );
  band('This colour cell to be filled manually by Sales Engg.', 12, salesFill, 6.2);
  band('FOR SALES USE ONLY', 14, salesBand, 7.5);

  const poNumber = sales.po_number || autoPoNumber(request);
  const contacts = frontsheetContacts(request, sales);
  const projectRows = [
    ['CLIENT NAME', sales.client_name || request.company_name],
    ['PROJECT NAME', request.project_name?.trim() || (sales.project_name?.trim() !== request.enquiry_product?.trim() ? sales.project_name : '')],
    ['SITE LOCATION', sales.site_location?.trim() || request.site_location?.trim() || ''],
    ['QUOTATION REF NO', sales.quotation_ref || request.quotation_number],
    ['PO/LOI NO & DATE', `${poNumber} Dated ${documentDate}`],
    ['CUSTOMER CONTACT DETAILS (TECH)', contacts.tech_contact],
    ['COMMERCIAL CONTACT (PHONE NUMBER / EMAIL)', contacts.comm_contact],
    ['CONSULTANT', sales.consultant || request.consultant || 'NA'],
    ['BASIC VALUE (Without GST)', poAmount(sales.basic_value || request.quotation_total, 'Rs. 0')],
  ];
  projectRows.forEach(([label, value], index) => row(
    [String(index + 1), label, value ?? '-'],
    [18, 148, 366],
    10.8,
    [{ font: bold, size: 5.7, align: 'center' }, { font: bold, size: 5.7 }, { font: bold, size: 5.8, fill: salesFill }],
  ));

  band('COMMERCIAL TERMS AGREED BY SALES TEAM', 14, white, 7);
  row(
    ['SR.', 'DESCRIPTION', 'STANDARD GUIDELINES', 'TO BE FILLED BY SALES ENGG'],
    [18, 148, 250, 116],
    14,
    Array(4).fill({ font: bold, size: 6.2, align: 'center' }),
  );

  const salesRows = [
    { sr: '1', label: 'LOI / PO', guideline: 'Received/Not Received/Email or Verbal Confirmation', value: sales.loi_po_status, height: 10.5 },
    { sr: '2', label: 'Drawing Submission', guideline: 'Approx 7 Days after receipt of PO/LOI', value: sales.drawing_submission, height: 10.5 },
    { sr: '3', label: 'Payment Terms', guideline: '', value: sales.payment_terms, height: 10.5 },
    { sr: 'a.', label: 'Advance %', guideline: 'Min 10% advance', value: poPercent(sales.advance_percent, ''), height: 10.5 },
    { sr: 'b.', label: 'ABG to be given for advance', guideline: 'YES / NO', value: sales.abg_advance, height: 10.5 },
    { sr: 'c.', label: 'Balance', guideline: 'Proforma Invoice before dispatch / 60 days LC/PDC before delivery', value: sales.balance_terms, height: 13 },
    { sr: 'd.', label: 'Credit Days', guideline: '', value: poUnit(sales.credit_days, 'Days'), height: 10.5 },
    { sr: 'd.', label: 'Warranty', guideline: 'Months from supply', value: poUnit(sales.warranty, 'Months'), height: 10.5 },
    { sr: 'e.', label: 'PBG/Corporate Guarantee', guideline: 'YES / NO', value: sales.pbg_corporate_guarantee, height: 10.5 },
    { sr: '4', label: 'Delivery Time Committed', guideline: 'Standard 12 to 13 weeks FROM DRAWING APPROVAL', value: poUnit(sales.delivery_time, 'Weeks'), height: 13 },
    { sr: '5', label: 'Commissioning Support', guideline: 'For HT PO value above 12L and LT PO above 20 and within 100 Kms of Pune or Mumbai will be free supervision only; all other support is chargeable.', value: sales.commissioning_support, height: 26 },
    { sr: '6', label: 'Commissioning Support in Rs.', guideline: 'If above criteria are not fulfilled mention the amount in Rs.', value: sales.commissioning_support === 'No' ? 'Nil' : poAmount(sales.commissioning_support_rs, ''), height: 12 },
    { sr: '7', label: 'Taxes & Duties', guideline: '18% GST / 0.1% / Export / SEZ', value: poPercent(sales.taxes_duties, ''), height: 11 },
    { sr: '8', label: 'Transportation', guideline: 'Customer Scope / Vivid Scope (Transportation Value in Rs. Considered)', value: sales.transportation_scope === 'Customer Scope' ? 'Customer Scope'
      : [sales.transportation_scope, poAmount(sales.transportation, '')].filter(Boolean).join(' - '), height: 13 },
    { sr: '9', label: 'Customer / Consultant Liaisoning', guideline: 'To be Considered in Rs.', value: poAmount(sales.liaisoning, ''), height: 11 },
    { sr: '10', label: 'Special Packing Charges if required', guideline: '', value: sales.packing_type, height: 11 },
    { sr: '11', label: 'Special Packing Charges', guideline: 'To be considered in Rs.', value: poAmount(sales.packing_charges, ''), height: 11 },
    { sr: '12', label: 'Unloading and Installation', guideline: 'To be considered in Rs.', value: poAmount(sales.unloading_installation, ''), height: 11 },
    { sr: '13', label: 'Any Special Payment Terms / Note', guideline: '', value: sales.special_note, height: 27 },
  ];
  salesRows.forEach((item) => row(
    [item.sr, item.label, item.guideline, item.value || '-'],
    [18, 148, 250, 116],
    item.height,
    [{ font: bold, size: 5.4, align: 'center' }, { font: bold, size: 5.5 }, { size: 5.25, align: 'center' }, { size: 5.5, align: 'center', fill: salesFill }],
  ));

  band('This colour cell to be filled manually by Estimation HOD', 13, estimationFill, 6.2);
  band('FOR ESTIMATION USE ONLY', 14, salesBand, 7.5);

  row(['', 'Estimation Engineer', est.estimator_name || request.assigned_engineer_name || '-'],
    [18, 148, 366], 12,
    [{}, { font: bold, size: 5.8 }, { size: 5.8, fill: estimationFill }]);

  const estimationRows = [
    { sr: '1', label: 'PO VALUE (WITHOUT GST) SALES', value: poAmount(est.po_value || sales.basic_value || request.quotation_total) },
    { sr: '2', label: 'Basic value without Margin & Overhead', value: poAmount(est.basic_without_margin) },
    { sr: '3', label: 'Add Transportation Charges', guideline: 'Vivid Scope/Customer Scope', detail: est.transportation_scope, value: poAmount(est.transportation_charges) },
    { sr: '4', label: 'Add Customer / Consultant Liaisoning', value: poAmount(est.liaisoning) },
    { sr: '5', label: 'Add Special Packing Charges if required', guideline: 'Standard / Wooden / Seaworthy Extra', detail: est.packing_scope, value: poAmount(est.packing_charges) },
    { sr: '6', label: 'Add Commissioning Support', guideline: 'Customer Scope / Vivid Scope', detail: est.commissioning_scope, value: poAmount(est.commissioning_support) },
    { sr: '7', label: 'Add Unloading and installation', guideline: 'Customer Scope / Vivid Scope', detail: est.unloading_scope, value: poAmount(est.unloading_installation) },
    { sr: '8', label: 'Add Finance Charges', guideline: 'Hundi / LC / Above 30 days', value: poAmount(est.finance_charges) },
    { sr: 'A', label: 'Total of all expenses', value: poAmount(est.total_expenses) },
    { sr: 'B', label: 'Overhead in percentage', detail: est.overhead_percent, value: poAmount(est.overhead_amount) },
    { sr: 'C', label: 'Net MARGIN', detail: est.net_margin_percent, value: poAmount(est.net_margin_amount) },
  ];
  estimationRows.forEach((item) => row(
    [item.sr, item.label, item.guideline || '', item.detail || '', item.value || '-'],
    [18, 148, 176, 74, 116],
    10.5,
    [
      { font: bold, size: 5.4, align: 'center' },
      { font: bold, size: 5.4 },
      { size: 5.1, align: 'center' },
      { font: bold, size: 5.4, align: 'center', fill: estimationFill },
      { font: bold, size: 5.5, align: 'right', fill: estimationFill },
    ],
  ));

  band('SWITCHGEAR MAKE & BASIC RATES', 13, estimationFill, 7);
  const rateRows = [
    { sr: 'A', label: 'SWITCHGEAR MAKE', guideline: 'ABB/SCHNEIDER/L&T', standard: '', value: est.switchgear_make },
    { sr: 'B', label: 'FABRICATION RATE', guideline: 'CRCA/SS/GI', standard: '150/Kg', value: poAmount(est.fabrication_rate) },
    { sr: 'C', label: 'ALUMINIUM RATE', guideline: '', standard: '450/Kg', value: poAmount(est.aluminium_rate) },
    { sr: 'D', label: 'COPPER RATE', guideline: 'BARE/TINNED', standard: '1500/Kg', value: poAmount(est.copper_rate) },
  ];
  rateRows.forEach((item) => row(
    [item.sr, item.label, item.guideline, item.standard, item.value || '-'],
    [18, 148, 176, 74, 116],
    10.5,
    [
      { font: bold, size: 5.4, align: 'center' },
      { font: bold, size: 5.4 },
      { size: 5.2, align: 'center' },
      { size: 5.2, align: 'center' },
      { font: bold, size: 5.5, align: 'center', fill: estimationFill },
    ],
  ));
  row(
    ['E', 'NOTE-', est.note || '', '', ''],
    [18, 148, 176, 74, 116],
    20,
    [{ font: bold, size: 5.4, align: 'center' }, { font: bold, size: 5.4 }, { size: 5.3, fill: estimationFill }, { fill: estimationFill }, { fill: estimationFill }],
  );

  row(
    ['', '', 'NAME', 'SIGNATURE'],
    [18, 148, 250, 116],
    11,
    [{}, {}, { font: bold, size: 6, align: 'center' }, { font: bold, size: 6, align: 'center' }],
  );
  const approvalRows = [
    ['Order Finalized by', est.finalized_by || sheet.sales_submitted_by_name || '-', sheet.head_approved_at ? poDateTime(sheet.head_approved_at) : ''],
    ['Estimation Head Approval', est.hod_approval || sheet.head_approved_by_name || '-', sheet.head_approved_at ? poDateTime(sheet.head_approved_at) : ''],
    ['MD Approval', sheet.approval_required ? (sheet.md_approval_status === 'approved' ? sheet.md_decided_by_name || '-' : '-') : est.md_approval || sheet.md_decided_by_name || '-', sheet.approval_required ? (sheet.md_approval_status === 'approved' && sheet.md_decided_at ? poDateTime(sheet.md_decided_at) : '') : (sheet.head_approved_at ? poDateTime(sheet.head_approved_at) : '')],
  ];
  approvalRows.forEach(([label, name, signature]) => row(
    ['', label, name, signature],
    [18, 148, 250, 116],
    14,
    [{}, { font: bold, size: 5.8, align: 'center' }, { size: 5.8, align: 'center', fill: salesFill }, { size: 5.2, align: 'center' }],
  ));

  return pdfDoc.save();
}

async function generatePoSheetPdf(id, user) {
  if (!canReadFullFrontsheet(user)) throw access.denied();
  const request = await getRequest(id, user);
  requireFrontsheet(request);
  const sheet = await getPoSheet(id, user);
  const poNumber = sheet.sales_data?.po_number || autoPoNumber(request);
  return {
    template: sheet.sales_data?.format_version === 2 ? 'standard-v2' : 'neosol-v1',
    filename: `Front-Sheet-${safePdfFilename(poNumber)}.pdf`,
    pdf: await buildPoFrontSheetPdf(request, sheet),
  };
}

module.exports = {
  getVisibleRequest,
  buildPoFrontSheetPdf,
  generatePoSheetPdf,
  getPoSheet,
  approvePoSheet,
  declinePoSheet,
  savePoEstimation,
  upsertPoSheet,
  discardRequest,
  deleteEstimationRequest,
  deleteFrontsheet,
  setEstimationWorkflowState,
  markClientApproved,
  requestSalesRevision,
  reviewSalesRevision,
  approveRequest,
  assignRequest,
  createOrUpdateRequestQuotation,
  getUploadedRequestQuotationPdf,
  getRequest,
  listEstimationRequests,
  listAdditionalPerformance,
  markQuotationSent,
  requestRevision,
  reorderTeamPriorities,
  sendUploadedRequestQuotation,
  submitForReview,
  submitLeadToEstimation,
  updateEnquiryState,
  uploadRequestQuotationPdf,
};
