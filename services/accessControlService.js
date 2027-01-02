const pool = require('../config/db_connection');

const roles = ['admin', 'sales_head', 'salesperson', 'sales_engineer', 'presales'];
const keys = ['leads.read', 'leads.assign', 'tasks.read', 'tasks.assign'];
// Keep sales roles separate because lead filters use this list.
const estimationRoles = ['estimation_head', 'estimation_manager', 'estimation_engineer'];
const estimationKeys = ['estimation.read', 'estimation.assign'];
const departmentKeys = { sales: keys, estimation: [...estimationKeys, 'frontsheet.read', 'reports.read'], presales: [...keys, ...estimationKeys] };
async function permissionKeys(role, customRole, db = pool) {
  if (customRole) {
    const { rows } = await db.query("SELECT to_jsonb(r)->>'department' AS department FROM access_roles r WHERE role_key=$1", [customRole]);
    if (!rows.length) return [];
    if (rows[0].department) return departmentKeys[rows[0].department];
  }
  if (estimationRoles.includes(role)) return departmentKeys.estimation;
  return roles.includes(role) || customRole ? keys : [];
}
const scopes = ['ALL', 'TEAM', 'SELF', 'NONE'];
const denied = () => Object.assign(new Error('Access denied.'), { statusCode: 403 });

async function loadPermissions(req, res, next) {
  const allowed = await permissionKeys(req.user.role, req.user.access_role);
  if (allowed.length) {
    const { rows } = await pool.query(
      `SELECT k, COALESCE(o.scope,p.scope,'NONE') AS scope,
         CASE WHEN o.id IS NOT NULL THEN 'override' WHEN p.id IS NOT NULL THEN 'role' ELSE 'default' END AS source,
         (o.id IS NULL AND COALESCE(p.legacy_task_visibility,FALSE)) AS legacy
       FROM unnest($1::text[]) k
       LEFT JOIN role_permissions p ON p.role=$2 AND p.permission_key=k
       LEFT JOIN user_permission_overrides o ON o.user_id=$3 AND o.permission_key=k`,
      [allowed, req.user.access_role || req.user.role, req.user.id]);
    // Before migration 038 there are no built-in estimation defaults.
    if (!req.user.access_role && estimationRoles.includes(req.user.role) && rows.every(row => row.source === 'default')) return next();
    req.user.permissions = Object.fromEntries(rows.map(({ k, ...value }) => [k, value]));
  }
  next();
}

function scope(user, key) {
  return user.permissions?.[key]?.scope || 'NONE';
}

function requirePermission(key) {
  return (req, res, next) => scope(req.user, key) === 'NONE' ? next(denied()) : next();
}

// All SQL expressions and placeholders are server constants. Values are bound by the caller.
function ownerFilter(user, key, owner, actor) {
  return ownerScopeFilter(scope(user, key), owner, actor);
}

function ownerScopeFilter(readScope, owner, actor) {
  switch (readScope) {
    case 'ALL': return 'TRUE';
    case 'SELF': return `(${owner} = ${actor})`;
    case 'TEAM': return `(${owner} = ${actor} OR EXISTS (
      SELECT 1 FROM teams t JOIN team_members tm ON tm.team_id=t.id
      JOIN users member ON member.id=tm.user_id AND member.is_active
      WHERE t.is_active AND t.manager_id=${actor} AND tm.user_id=${owner}))`;
    default: return 'FALSE';
  }
}

function leadOwner(alias) {
  return `COALESCE(${alias}.sales_owner_id, (SELECT legacy.user_id FROM legacy_lead_owners legacy
    WHERE legacy.lead_id=${alias}.id AND legacy.original_name=${alias}.assigned_to))`;
}

function leadFilter(user, alias, actor) {
  return ownerFilter(user, 'leads.read', leadOwner(alias), actor);
}

// Priority changes and estimation manager activity remain limited to the managed sales team.
function salesPerformanceFilter(alias, actor) {
  return ownerScopeFilter('TEAM', leadOwner(alias), actor);
}

function taskFilter(user, alias, actor, { forWrite = false } = {}) {
  const owner = `COALESCE(${alias}.assigned_to_user_id,${alias}.created_by_user_id)`;
  if (user.permissions?.['tasks.read']?.legacy) {
    const eligible = user.role === 'presales' ? "'sales_engineer','salesperson'" :
      "'admin','sales_head','presales','sales_engineer','salesperson'";
    return `(${owner}=${actor} OR EXISTS (SELECT 1 FROM users participant
      WHERE participant.id IN (${alias}.assigned_to_user_id,${alias}.created_by_user_id)
      AND participant.role IN (${eligible})))`;
  }
  const allowed = ownerFilter(user, 'tasks.read', owner, actor);
  // Peer visits are visible across teams, but remain under the owning team's control.
  if (!forWrite && user.role === 'sales_head' && scope(user, 'tasks.read') === 'TEAM') {
    return `(${allowed} OR EXISTS (SELECT 1 FROM users peer
      WHERE peer.role='sales_head' AND peer.id <> ${actor}
        AND peer.id IN (${alias}.assigned_to_user_id, ${alias}.created_by_user_id, ${alias}.assigned_by_user_id)))`;
  }
  return allowed;
}

async function assignable(user, key, id = null, db = pool) {
  const eligible = key === 'estimation.assign' ? ['estimation_manager', 'estimation_engineer'] : ['salesperson', 'sales_engineer', 'presales'];
  if (key === 'leads.assign' || (key === 'tasks.assign' && user.role === 'sales_head')) eligible.push('sales_head');
  const result = await db.query(
    `SELECT u.id, trim(concat_ws(' ',u.first_name,u.last_name)) AS name, u.role
     FROM users u WHERE u.is_active AND u.role=ANY($1::text[])
       AND ($2::bigint IS NULL OR u.id=$2) AND $3::bigint IS NOT NULL
       AND ${ownerFilter(user, key, 'u.id', '$3')}
     ORDER BY name,u.id`, [eligible, id, user.id]);
  return result.rows;
}

async function target(user, key, value, db = pool) {
  if (scope(user, key) === 'NONE') throw denied();
  const id = value ?? (scope(user, key) === 'SELF' ? user.id : null);
  if (scope(user, key) === 'SELF' && String(id) !== String(user.id)) throw denied();
  if (!/^[1-9]\d*$/.test(String(id))) throw denied();
  const [person] = await assignable(user, key, id, db);
  if (!person) throw denied();
  return person;
}

async function audit(db, actor, entity, id, before, after) {
  await db.query(`INSERT INTO access_audit(actor_id,entity,entity_key,previous_value,new_value)
    VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)`,
  [actor.id, entity, String(id), JSON.stringify(before), JSON.stringify(after)]);
}

module.exports = { estimationRoles, departmentKeys, permissionKeys, ownerFilter, roles, keys, scopes, loadPermissions, scope, requirePermission, leadOwner, leadFilter, salesPerformanceFilter, taskFilter, assignable, target, audit, denied };
