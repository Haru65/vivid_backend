const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

// Opt-in only. Require a disposable local socket and isolate all objects in a fresh schema.
test(
  'MD dashboard scope, totals, layout and workflow',
  { skip: !process.env.ACCESS_TEST_SOCKET },
  async (t) => {
    assert.match(process.env.ACCESS_TEST_SOCKET, /^\/tmp\/vivid-test\.[A-Za-z0-9]+$/);
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL =
      'postgresql://localhost:55491/postgres?host=' + encodeURIComponent(process.env.ACCESS_TEST_SOCKET);
    const pool = require('../config/db_connection');
    const schema = 'access_test_' + process.pid;
    const runtime = 'md_runtime_' + process.pid;
    pool.options.options = '-c search_path=' + schema;
    await pool.query('CREATE SCHEMA ' + schema);
    t.after(async () => {
      await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
      await pool.query('DROP ROLE IF EXISTS ' + runtime);
      await pool.end();
    });
    assert.equal((await pool.query('SELECT current_schema() AS s')).rows[0].s, schema);
    await require('../config/db_schema').createSchemas();
    const migration = fs.readFileSync(
      path.join(__dirname, '../migrations/033_team_based_access_control.sql'),
      'utf8',
    );
    await pool.query(`
    INSERT INTO users(first_name,role,email,password_hash)
      SELECT 'Employee'||i, CASE WHEN i IN (2,6) THEN 'sales_head' ELSE 'sales_engineer' END,i||'@example.com','-' FROM generate_series(2,6) i;
    INSERT INTO customers(company_name,contact_person_name,contact_person_phone) VALUES ('Client','Contact','9999999999');
    INSERT INTO leads(company_name,contact_person_name,contact_person_email,contact_person_phone,enquiry_date,lead_status,sales_owner_id,assigned_to,customer_id)
      SELECT 'Company'||id,'Contact',email,'9999999999',CURRENT_DATE,'New',id,first_name,1 FROM users WHERE id BETWEEN 2 AND 5 ORDER BY id;
    INSERT INTO lead_activities(lead_id,content,actor_name) SELECT id,company_name,'Sales' FROM leads;
    INSERT INTO visit_tasks(customer_id,client_name,company_name,location,reason_for_visit,meeting_at,created_by_user_id,created_by_name,assigned_to_user_id,assigned_to_name)
      SELECT 1,'Contact',company_name,'City','Visit',now()+interval '1 day',2,'Employee2',sales_owner_id,assigned_to FROM leads WHERE sales_owner_id>2 ORDER BY id;
  `);
    await pool.query('UPDATE leads SET sales_owner_id=NULL WHERE id=2');
    await pool.query(migration);
    const allocationMigration = fs.readFileSync(
      path.join(__dirname, '../migrations/034_team_member_allocations.sql'),
      'utf8',
    );
    await pool.query(allocationMigration);
    await pool.query(
      "INSERT INTO users(first_name,email,password_hash,role) VALUES ('Other Admin','other@example.com','-','admin')",
    );
    await pool.query("UPDATE users SET first_name='Employee3' WHERE id=5");
    const { authenticateToken, signUserToken } = require('../middleware/auth');
    const app = express();
    app.use(
      express.json(),
      authenticateToken,
      require('../services/accessControlService').loadPermissions,
    );
    app.use('/settings', require('../routes/settings'));
    app.use(
      require('../routes/mdDashboard'),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => server.close());
    const tokens = new Map();
    async function api(id, url, status = 200, method = 'GET', body) {
      if (!tokens.has(id)) tokens.set(id, signUserToken({ id, role: 'admin' }));
      const response = await fetch('http://127.0.0.1:' + server.address().port + url, {
        method,
        headers: { Authorization: 'Bearer ' + tokens.get(id), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.status !== status)
        assert.fail(url + ' ' + response.status + ' ' + (await response.text()));
      return response.headers.get('content-type').includes('json') ? response.json() : response.arrayBuffer();
    }
    for (const n of ['036', '037', '038', '044', '044']) {
      const dir = path.join(__dirname, '../migrations');
      await pool.query(
        fs.readFileSync(
          path.join(
            dir,
            fs.readdirSync(dir).find((f) => f.startsWith(n)),
          ),
          'utf8',
        ),
      );
    }
    await pool.query(`
    INSERT INTO teams(name,department,manager_id) VALUES('North','sales',2);
    INSERT INTO team_members(team_id,user_id) VALUES(1,3);
    UPDATE leads SET lead_status=CASE id WHEN 1 THEN 'Won' WHEN 2 THEN 'Lost' WHEN 3 THEN 'Dropped' ELSE 'New' END;
    INSERT INTO quotations(lead_id,company_name,billing_name,billing_address,quotation_number,total_amount,sent_at,is_current_revision)
      VALUES (1,'A','B','C','old',500,now(),false),(1,'A','B','C','new',100,now(),true),(4,'A','B','C','open',30,null,true);
    INSERT INTO users(first_name,role,email,password_hash) VALUES('Head','estimation_head','head@example.com','-');
    INSERT INTO estimation_requests(lead_id,requested_by_name,status) VALUES(4,'Head','po_submitted_to_estimation'),(1,'Head','po_submitted_to_head');
    INSERT INTO po_closure_sheets(lead_id,estimation_request_id,status,md_approval_status,estimation_data)
      VALUES(4,1,'submitted_to_estimation',null,'{}'),(1,2,'submitted_to_head','pending','{"net_margin_percent":12}');
    UPDATE estimation_requests SET po_closure_sheet_id=id;
  `);
    await api(2, '/config', 403);
    await api(2, '/approve', 403, 'POST', { request: 2 });
    const { updateMasterSettings, getMasterSettings } = require('../controller/settings');
    assert.equal((await api(1, '/config')).enabled.length, 7);
    const masters = await getMasterSettings();
    masters.dashboard_widgets.admin = ['monthly_trend', 'md_live_deals', 'md_outcome_summary'];
    await updateMasterSettings(masters, {role:'admin'});
    assert.deepEqual((await api(1, '/config')).enabled, ['md_live_deals', 'md_outcome_summary']);
    masters.dashboard_widgets.admin = ['monthly_trend'];
    await updateMasterSettings(masters, {role:'admin'});
    assert.deepEqual((await getMasterSettings()).dashboard_widgets.admin, ['monthly_trend']);
    assert.deepEqual((await api(1, '/config')).enabled, []);
    masters.dashboard_widgets.admin.push('md_live_deals');
    await updateMasterSettings(masters, {role:'admin'});
    const layout = [{ id: 'md_live_deals', width: 9 }];
    await api(1, '/layout', 400, 'PUT', [...layout, ...layout]);
    await api(1, '/layout', 400, 'PUT', [{ id: 'alert', width: 12 }]);
    await api(1, '/layout', 200, 'PUT', layout);
    assert.deepEqual((await api(1, '/config')).layout, layout);
    assert.equal((await api(7, '/config')).layout, undefined);

    // Reproduce enabling a widget after a personal layout has already been saved.
    const changes = await api(1, '/settings/masters');
    const saveMasters = () => api(1, '/settings/masters', 200, 'PUT', changes);
    changes.dashboard_widgets.admin.push('md_outcome_summary');
    await saveMasters();
    const added = await api(1, '/config');
    assert.deepEqual(added.layout, layout);
    assert.ok(added.enabled.includes('md_outcome_summary'));
    assert.deepEqual(added.hidden, []);
    await api(1, '/layout', 200, 'PUT', layout);
    await saveMasters();
    assert.deepEqual((await api(1, '/config')).hidden, ['md_outcome_summary']);
    assert.deepEqual((await api(7, '/config')).hidden, []);
    changes.dashboard_widgets.admin.pop();
    await saveMasters();
    assert.deepEqual((await api(1, '/config')).enabled, ['md_live_deals']);
    changes.dashboard_widgets.admin.push('md_outcome_summary');
    await saveMasters();
    assert.deepEqual((await api(1, '/config')).hidden, []);
    assert.deepEqual((await api(1, '/config')).layout, layout);
    const month = require('../services/mdReport').date(new Date()).slice(0, 7);
    for (const id of [2, 3]) await api(1, '/target', 200, 'POST', { id, month, amount: '200' });
    const end = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10);
    const range = '?startDate=' + month + '-01&endDate=' + end;
    const summary = await api(1, '/summary' + range);
    assert.equal(summary.amount, 10000);
    assert.equal(summary.sent, 1);
    assert.equal(summary.open, 0);
    assert.equal(summary.rate, 50);
    assert.equal(summary.margin, null);
    const [team] = await api(1, '/sales_team_comparison' + range + '&teamId=2');
    assert.equal(team.target, 40000);
    assert.equal(team.achievement, 25);
    assert.equal(team.members.length, 2);
    assert.equal((await api(1, '/summary' + range + '&engineerId=3')).won, 0);
    for (const key of [
      'monthly_orders_target',
      'pipeline_by_stage',
      'watch',
      'live_deals',
      'estimation_performance',
      'loss_analysis',
      'sales_distribution',
      'outcome_summary',
      'approvals',
      'alert',
      'details',
    ])
      await api(1, '/' + key + range);
    assert.equal((await api(1, '/remind', 200, 'POST', {})).count, 1);
    assert.equal((await api(1, '/remind', 200, 'POST', {})).count, 0);
    await api(1, '/ask', 200, 'POST', { sheet: 2, comments: 'Confirm margin' });
    await api(1, '/approve', 200, 'POST', { request: 2 });
    assert.equal((await api(1, '/summary' + range)).margin, 12);
    await api(1, '/approve', 400, 'POST', { request: 2 });
    await pool.query(
      "UPDATE estimation_requests SET status='po_submitted_to_head' WHERE id=1; UPDATE po_closure_sheets SET status='submitted_to_head',md_approval_status='pending' WHERE id=1",
    );
    await api(1, '/reject', 400, 'POST', { request: 1, comments: '' });
    await api(1, '/reject', 200, 'POST', { request: 1, comments: 'Revise terms' });
    assert.equal(
      (await pool.query('SELECT md_decision_comments FROM po_closure_sheets WHERE id=1')).rows[0]
        .md_decision_comments,
      'Revise terms',
    );
    await pool.query(
      "INSERT INTO user_permission_overrides(user_id,permission_key,scope) VALUES (1,'leads.read','SELF')",
    );
    await api(1, '/summary' + range, 403);

    // Exercise the deployment split between the migration owner and the CRM role.
    const client = await pool.connect();
    try {
      await client.query(`CREATE ROLE ${runtime} NOLOGIN;
        GRANT USAGE ON SCHEMA ${schema} TO ${runtime};
        GRANT SELECT, UPDATE ON leads TO ${runtime};
        SET ROLE ${runtime}`);
      for (const table of ['md_layouts', 'md_targets', 'lead_status_history']) {
        await assert.rejects(client.query('SELECT * FROM ' + table), {code: '42501'});
      }
      await client.query('RESET ROLE');
      const grants = fs.readFileSync(path.join(__dirname, '../migrations/045_md_dashboard_grants.sql'), 'utf8')
        .replaceAll('public.', schema + '.').replaceAll('TO vivid;', 'TO ' + runtime + ';');
      await client.query(grants);
      await client.query(grants);
      await client.query('SET ROLE ' + runtime);
      await client.query(`
        SELECT widgets FROM md_layouts;
        SELECT amount FROM md_targets;
        INSERT INTO md_layouts VALUES (7,'[]') ON CONFLICT(user_id) DO UPDATE SET widgets=excluded.widgets;
        INSERT INTO md_targets VALUES (2,'2026-01-01',100) ON CONFLICT(user_id,month) DO UPDATE SET amount=excluded.amount;
        UPDATE leads SET lead_status='Negotiation' WHERE id=4;
        INSERT INTO md_events(actor,kind,payload,sheet_id) VALUES(1,'remind','{}',1)
          ON CONFLICT DO NOTHING RETURNING sheet_id;`);
      assert.equal((await client.query('SELECT status FROM lead_status_history WHERE lead_id=4 ORDER BY id DESC LIMIT 1')).rows[0].status,'Negotiation');
      await assert.rejects(client.query('SELECT payload FROM md_events'), {code:'42501'});
      await assert.rejects(client.query('DELETE FROM md_targets'), {code:'42501'});
    } finally {
      await client.query('ROLLBACK; RESET ROLE');
      client.release();
    }
  },
);
