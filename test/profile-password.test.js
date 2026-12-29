const test = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db_connection');
const { updateProfile } = require('../controller/profileController');
const { hashPassword, verifyPassword } = require('../controller/userManagement');

test('an estimation engineer can correct a wrong password and change only their own password', async t => {
  let stored = hashPassword('Original-01');
  const originalQuery = pool.query;
  t.after(() => { pool.query = originalQuery; });
  pool.query = async (sql, params) => {
    if (sql.startsWith('SELECT password_hash')) return { rows: [{ password_hash: stored }] };
    assert.match(sql, /SET password_hash = \$1/);
    assert.doesNotMatch(sql, /first_name|email|phone/);
    assert.equal(params[1], '71');
    assert.equal(params[2], stored);
    stored = params[0];
    return { rows: [{ id: '71' }] };
  };
  const change = async (current_password, userId = '71', password = 'Updated-02') => {
    const result = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
    await updateProfile({ user: { id: '71', role: 'estimation_engineer' }, params: { userId }, body: { current_password, password } }, result);
    return result;
  };
  assert.equal((await change('Original-01', '72')).code, 403);
  assert.equal((await change('')).code, 400);
  assert.equal((await change('wrong')).code, 400);
  assert.equal((await change('Original-01', '71', 'short')).code, 400);
  const result = await change('Original-01');
  assert.equal(result.code, 200);
  assert.deepEqual(result.data, { id: '71' });
  assert.ok(verifyPassword('Updated-02', stored));
  assert.ok(!verifyPassword('Original-01', stored));
});
