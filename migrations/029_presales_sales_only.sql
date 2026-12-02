-- Convert Presales from a hybrid Sales/Estimation role to Sales-only.
-- Existing estimator ownership is cleared and active work is returned to an
-- assignable queue. Quotation workflow links are preserved, but Presales is
-- removed as the quotation preparer.

BEGIN;

UPDATE estimation_requests AS request
SET assigned_engineer_id = NULL,
    assigned_engineer_name = NULL,
    current_assignee_id = CASE
      WHEN current_assignee_id IN (SELECT id FROM users WHERE role = 'presales') THEN NULL
      ELSE current_assignee_id
    END,
    estimation_priority_order = NULL,
    assigned_at = NULL,
    status = CASE
      WHEN status IN ('assigned', 'in_progress', 'submitted_for_review') THEN 'submitted'
      WHEN status IN ('revision_in_progress', 'revision_submitted_for_review') THEN 'revision_requested'
      WHEN status = 'on_hold' AND status_before_hold IN ('revision_requested', 'revision_in_progress', 'revision_submitted_for_review') THEN 'revision_requested'
      WHEN status = 'on_hold' AND status_before_hold IN ('assigned', 'in_progress', 'submitted_for_review') THEN 'submitted'
      ELSE status
    END,
    status_before_hold = CASE
      WHEN status = 'on_hold' AND status_before_hold IN ('assigned', 'in_progress', 'submitted_for_review', 'revision_requested', 'revision_in_progress', 'revision_submitted_for_review') THEN NULL
      ELSE status_before_hold
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE assigned_engineer_id IN (SELECT id FROM users WHERE role = 'presales')
   OR (assigned_engineer_id IS NULL AND LOWER(TRIM(assigned_engineer_name)) IN (
     SELECT LOWER(TRIM(CONCAT_WS(' ', first_name, last_name))) FROM users WHERE role = 'presales'
   ));

UPDATE estimation_requests
SET current_assignee_id = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE current_assignee_id IN (SELECT id FROM users WHERE role = 'presales');

UPDATE quotations
SET prepared_by_user_id = CASE
      WHEN prepared_by_user_id IN (SELECT id FROM users WHERE role = 'presales') THEN NULL
      ELSE prepared_by_user_id
    END,
    reviewed_by_user_id = CASE
      WHEN reviewed_by_user_id IN (SELECT id FROM users WHERE role = 'presales') THEN NULL
      ELSE reviewed_by_user_id
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE prepared_by_user_id IN (SELECT id FROM users WHERE role = 'presales')
   OR reviewed_by_user_id IN (SELECT id FROM users WHERE role = 'presales');

UPDATE po_closure_sheets
SET estimation_filled_by_user_id = NULL,
    estimation_filled_by_name = NULL,
    estimation_filled_at = NULL,
    status = CASE
      WHEN status IN ('estimation_in_progress', 'submitted_to_head') THEN 'submitted_to_estimation'
      ELSE status
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE estimation_filled_by_user_id IN (SELECT id FROM users WHERE role = 'presales')
   OR (estimation_filled_by_user_id IS NULL AND LOWER(TRIM(estimation_filled_by_name)) IN (
     SELECT LOWER(TRIM(CONCAT_WS(' ', first_name, last_name))) FROM users WHERE role = 'presales'
   ));

COMMIT;
