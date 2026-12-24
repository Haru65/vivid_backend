const { randomUUID } = require('node:crypto');
const { USER_ROLES } = require('../controller/userManagement');
const router = require('express').Router();
const pool = require('../config/db_connection');
const { requireRoles } = require('../middleware/auth');
const { roles, estimationRoles, keys, scopes, audit, departmentKeys, permissionKeys, assignable } = require('../services/accessControlService');

const legacyEstimationKeys = ['estimation.read', 'estimation.assign'];
const editableRoles = [...roles, ...estimationRoles];

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { statusCode: 400 });
}
function id(value) {
  check(/^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)), 'Invalid identifier.');
  return String(value);
}
async function transaction(work) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

router.get('/me', (req, res) => res.json(req.user.permissions || {}));
router.get('/estimation-targets', async (req, res) => res.json(await assignable(req.user, 'estimation.assign')));
router.use(requireRoles('admin'));

async function departmentsReady() {
  const result = await pool.query("SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('access_roles') AND attname='department' AND NOT attisdropped");
  return !!result.rowCount;
}

async function roleCatalogReady() {
  const { rows } = await pool.query("SELECT to_regclass('access_roles') IS NOT NULL AS ready");
  return rows[0].ready;
}

router.post('/roles', async (req, res) => {
  const { name, department, permissions = {} } = req.body || {};
  const workflows = { sales: 'sales_engineer', estimation: 'estimation_engineer', presales: 'presales' };
  const legacy = department === undefined;
  check(legacy || (typeof department === 'string' && Object.hasOwn(workflows, department) && !('base_role' in req.body)), 'Choose a department.');
  const base_role = legacy ? req.body?.base_role : workflows[department];
  let allowed = legacy ? keys : departmentKeys[department];
  if (department === 'estimation') {
    const ready = await pool.query("SELECT 1 FROM role_permissions WHERE role='estimation_head' AND permission_key='frontsheet.read'");
    if (!ready.rowCount) allowed = legacyEstimationKeys;
  }
  const label = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  check(label && label.length <= 80, 'Enter a role name of up to 80 characters.');
  check(!USER_ROLES.has(label.toLowerCase().replace(/[ -]/g, '_')), 'This name is reserved for a built-in role.');
  if (legacy) check(roles.includes(base_role) && base_role !== 'admin', 'Choose a sales workflow.');
  check(permissions && typeof permissions === 'object' && !Array.isArray(permissions) &&
    Object.entries(permissions).every(([key, value]) => allowed.includes(key) && scopes.includes(value)), 'Invalid role permissions.');
  check(await roleCatalogReady(), 'Apply database migration 036 before creating custom roles.');
  const ready = await departmentsReady();
  if (legacy) check(!ready, 'Choose a department.');
  else check(ready, 'Apply database migration 037 before creating department roles.');
  const created = await transaction(async db => {
    const roleKey = 'custom_' + randomUUID();
    const result = legacy ? await db.query(`INSERT INTO access_roles(role_key,name,base_role)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING role_key,name,base_role`, [roleKey,label,base_role])
      : await db.query(`INSERT INTO access_roles(role_key,name,base_role,department)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING role_key,name,base_role,department`,
      [roleKey,label,base_role,department]);
    if (!result.rowCount) throw Object.assign(new Error('A role with this name already exists.'), { statusCode: 409 });
    const defaults = Object.fromEntries(allowed.map(key => [key, permissions[key] ?? 'NONE']));
    await db.query(`INSERT INTO role_permissions(role,permission_key,scope)
      SELECT $1,key,value FROM jsonb_each_text($2::jsonb)`, [roleKey,JSON.stringify(defaults)]);
    await audit(db, req.user, 'access_role', roleKey, null, { ...result.rows[0], permissions: defaults });
    return result.rows[0];
  });
  res.status(201).json(created);
});

const teamSelect = `SELECT t.*, ARRAY(SELECT user_id FROM team_members WHERE team_id=t.id ORDER BY user_id) AS members FROM teams t`;
router.get('/', async (req, res) => {
  const [teams, defaults, overrides, allocations] = await Promise.all([
    pool.query(teamSelect + ' ORDER BY t.name,t.id'),
    pool.query('SELECT role, permission_key, scope, legacy_task_visibility FROM role_permissions'),
    pool.query('SELECT user_id, permission_key, scope FROM user_permission_overrides'),
    pool.query(`SELECT tm.team_id, tm.user_id, tm.allocated_by, trim(concat_ws(' ',u.first_name,u.last_name)) AS admin_name
      FROM team_members tm JOIN teams t ON t.id=tm.team_id AND t.is_active
      JOIN users u ON u.id=tm.allocated_by
      WHERE tm.allocated_by<>$1 ORDER BY tm.user_id, tm.allocated_by, tm.team_id`, [req.user.id]),
  ]);
  const canCreateRoles = await roleCatalogReady();
  const customRoles = canCreateRoles ? (await pool.query(
    "SELECT role_key,name,base_role,to_jsonb(r)->>'department' AS department FROM access_roles r WHERE role_key<>base_role ORDER BY lower(name)"
  )).rows : [];
  const estimationReady = defaults.rows.some(row => row.role === 'estimation_head' && row.permission_key === 'frontsheet.read');
  const availableRoles = estimationReady ? editableRoles : roles;
  const availableKeys = estimationReady ? departmentKeys : { ...departmentKeys, estimation: legacyEstimationKeys };
  res.json({ estimationReady, allocations: allocations.rows, teams: teams.rows, defaults: defaults.rows, overrides: overrides.rows,
    customRoles, canCreateRoles, departmentKeys: await departmentsReady() ? availableKeys : null, roles: [...availableRoles, ...customRoles.map(item => item.role_key)], keys, scopes });
});

async function saveTeam(req, res) {
  const { name, department, manager_id, members, is_active } = req.body;
  check(typeof name === 'string' && name.trim() && name.length <= 150, 'Enter a team name.');
  check(typeof department === 'string' && department.trim() && department.length <= 100, 'Select a department.');
  check(typeof is_active === 'boolean' && Array.isArray(members), 'Invalid team settings.');
  const manager = id(manager_id);
  const people = [...new Set(members.map(id))];
  const team = await transaction(async db => {
    const teamId = req.params.id && id(req.params.id);
    const before = teamId ? (await db.query(teamSelect + ' WHERE t.id=$1 FOR UPDATE', [teamId])).rows[0] : null;
    check(!teamId || before, 'Team not found.');
    const ids = [...new Set([manager, ...people])];
    const valid = await db.query('SELECT id FROM users WHERE id=ANY($1::bigint[]) AND is_active FOR SHARE', [ids]);
    check(valid.rowCount === ids.length || (!is_active && before && manager === before.manager_id &&
      people.every(person => before.members.includes(person))), 'Choose active employees.');
    const values = [name.trim(), department.trim(), manager, is_active];
    const result = teamId
      ? await db.query('UPDATE teams SET name=$1, department=$2, manager_id=$3, is_active=$4, updated_at=now() WHERE id=$5 RETURNING id', [...values, teamId])
      : await db.query('INSERT INTO teams(name,department,manager_id,is_active) VALUES ($1,$2,$3,$4) RETURNING id', values);
    const saved = result.rows[0].id;
    await db.query('DELETE FROM team_members WHERE team_id=$1 AND NOT (user_id=ANY($2::bigint[]))', [saved, people]);
    await db.query('INSERT INTO team_members(team_id,user_id,allocated_by) SELECT $1, unnest($2::bigint[]), $3 ON CONFLICT DO NOTHING', [saved, people, req.user.id]);
    const after = (await db.query(teamSelect + ' WHERE t.id=$1', [saved])).rows[0];
    await audit(db, req.user, 'team', saved, before, after);
    return after;
  });
  res.json(team);
}
router.post('/teams', saveTeam);
router.put('/teams/:id', saveTeam);

router.put('/permissions/:kind/:key', async (req, res) => {
  const { kind, key } = req.params;
  const override = kind === 'user';
  check(override || kind === 'role', 'Invalid role.');
  if (!override && !editableRoles.includes(key)) check(key.startsWith('custom_') && await roleCatalogReady(), 'Invalid role.');
  const table = override ? 'user_permission_overrides' : 'role_permissions';
  const column = override ? 'user_id' : 'role';
  const entries = Object.entries(req.body || {});
  check(entries.length && entries.every(([k, v]) => (keys.includes(k) || departmentKeys.estimation.includes(k)) &&
    (scopes.includes(v) || (override && v === null))), 'Invalid permission settings.');
  await transaction(async db => {
    const subject = override
      ? (await db.query("SELECT role,to_jsonb(users)->>'access_role' AS access_role FROM users WHERE id=$1 FOR UPDATE", [id(key)])).rows[0]
      : { role: key, access_role: editableRoles.includes(key) ? null : key };
    const allowed = await permissionKeys(subject?.role, subject?.access_role, db);
    check(entries.every(([k]) => allowed.includes(k)), 'Permission unavailable for this role.');
    const read = async () => (await db.query(`SELECT * FROM ${table} WHERE ${column}=$1 ORDER BY permission_key FOR UPDATE`, [key])).rows;
    const before = await read();
    for (const [permission, value] of entries) {
      if (value === null) {
        await db.query('DELETE FROM user_permission_overrides WHERE user_id=$1 AND permission_key=$2', [key, permission]);
      } else {
        await db.query(`INSERT INTO ${table}(${column},permission_key,scope) VALUES ($1,$2,$3)
          ON CONFLICT (${column},permission_key) DO UPDATE SET scope=EXCLUDED.scope,updated_at=now()
          ${override ? '' : ',legacy_task_visibility=FALSE'}`, [key, permission, value]);
      }
    }
    await audit(db, req.user, table, key, before, await read());
  });
  res.json({ saved: true });
});
module.exports = router;
