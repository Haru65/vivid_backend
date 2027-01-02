const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const ExcelJS = require('exceljs');

// Opt-in only. Require a disposable local socket and isolate all objects in a fresh schema.
test('team access through authenticated CRM routes', { skip: !process.env.ACCESS_TEST_SOCKET }, async t => {
  assert.match(process.env.ACCESS_TEST_SOCKET, /^\/tmp\/vivid-test\.[A-Za-z0-9]+$/);
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://localhost:55491/postgres?host=' + encodeURIComponent(process.env.ACCESS_TEST_SOCKET);
  const pool = require('../config/db_connection');
  const schema = 'access_test_' + process.pid;
  pool.options.options = '-c search_path=' + schema;
  await pool.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
    await pool.end();
  });
  assert.equal((await pool.query('SELECT current_schema() AS s')).rows[0].s, schema);
  await require('../config/db_schema').createSchemas();
  const migration = fs.readFileSync(path.join(__dirname, '../migrations/033_team_based_access_control.sql'), 'utf8');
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
  await pool.query("UPDATE leads SET sales_owner_id=NULL WHERE id=2");
  await pool.query(migration);
  const allocationMigration = fs.readFileSync(path.join(__dirname, '../migrations/034_team_member_allocations.sql'), 'utf8');
  await pool.query(allocationMigration);
  await pool.query("INSERT INTO users(first_name,email,password_hash,role) VALUES ('Other Admin','other@example.com','-','admin')");
  await pool.query("UPDATE users SET first_name='Employee3' WHERE id=5");
  const { authenticateToken, signUserToken } = require('../middleware/auth');
  const app = express();
  app.use(express.json(), authenticateToken, require('../services/accessControlService').loadPermissions);
  for (const [url, file] of Object.entries({ auth:'auth', access:'access', leads:'lead_dashboard', tasks:'tasks', notifications:'notifications',
    meetings:'meetings', customers:'customers', quotations:'quotations', estimation:'estimation', logs:'activityLogs', changes:'leadChanges', erp:'erp' })) {
    app.use('/' + url, require('../routes/' + file));
  }
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const tokens = new Map();
  async function api(id, url, status = 200, method = 'GET', body) {
    if (!tokens.has(id)) tokens.set(id, signUserToken({ id, role: 'admin' }));
    const response = await fetch('http://127.0.0.1:' + server.address().port + url, {
      method, headers: { Authorization: 'Bearer ' + tokens.get(id), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status !== status) assert.fail(url + ' ' + response.status + ' ' + await response.text());
    return response.headers.get('content-type').includes('json') ? response.json() : response.arrayBuffer();
  }
  assert.equal((await api(1,'/access')).canCreateRoles,false);
  const roleMigration = fs.readFileSync(path.join(__dirname, '../migrations/036_custom_access_roles.sql'), 'utf8');
  await pool.query(roleMigration);
  await pool.query(roleMigration);
  const roleInput = { name:'Regional lead', base_role:'sales_engineer', permissions:{ 'leads.read':'ALL' } };
  await api(3,'/access/roles',403,'POST',roleInput);
  await api(1,'/access/roles',400,'POST',{...roleInput,base_role:'admin'});
  await api(1,'/access/roles',400,'POST',{...roleInput,name:'Sales Engineer'});
  await api(1,'/access/roles',400,'POST',{...roleInput,permissions:{'leads.assign':'INVALID'}});
  const created = await api(1,'/access/roles',201,'POST',roleInput);
  await api(1,'/access/roles',409,'POST',{...roleInput,name:' regional   LEAD '});
  const catalog = await api(1,'/access');
  assert.ok(catalog.roles.includes(created.role_key));
  assert.equal(catalog.defaults.filter(item => item.role === created.role_key && item.scope === 'NONE').length,3);
  const assigned = await api(1,'/auth/users/3',200,'PUT',{role:created.role_key});
  assert.equal(assigned.role,'sales_engineer');
  assert.equal(assigned.access_role,created.role_key);
  assert.equal((await api(3,'/leads')).length,4);
  await api(3,'/tasks',403);
  await api(1,'/access/permissions/user/3',200,'PUT',{'leads.read':'NONE'});
  await api(1,'/access/permissions/role/'+created.role_key,200,'PUT',{'leads.read':'SELF','tasks.read':'SELF'});
  await api(3,'/leads',403);
  assert.equal((await api(3,'/tasks')).length,1);
  await api(1,'/access/permissions/user/3',200,'PUT',{'leads.read':null});
  assert.equal((await api(3,'/leads')).length,1);
  assert.equal((await api(1,'/auth/users/3',200,'PUT',{role:'sales_engineer'})).access_role,null);
  assert.equal((await api(3,'/access/me'))['leads.assign'].scope,'SELF');
  const newUser = await api(1,'/auth/users',201,'POST',{role:created.role_key, first_name:'Test',email:'test-role@example.com',password:'temporary-test-password',is_active:false});
  assert.equal(newUser.access_role,created.role_key);
  assert.equal((await pool.query("SELECT * FROM access_audit WHERE entity='access_role'")).rowCount,1);
  const grant = (who, values) => api(1, '/access/permissions/' + who, 200, 'PUT', values);
  const team = { name:'Sales', department:'Sales', manager_id:2, members:[3], is_active:true };
  assert.equal((await api(2,'/leads')).length,4);
  assert.equal((await api(3,'/leads')).length,1);
  assert.equal((await api(5,'/leads')).length,1);
  await api(5,'/leads/2',404);
  // Identical sales_engineer roles, independent grants, same active sessions.
  await grant('user/3', { 'leads.read':'ALL', 'leads.assign':'ALL', 'tasks.read':'NONE', 'tasks.assign':'NONE' });
  assert.equal((await api(3,'/leads')).length,4);
  assert.equal((await api(4,'/leads')).length,1);
  assert.ok((await api(3,'/leads/assignable-users')).length > 1);
  assert.deepEqual((await api(4,'/leads/assignable-users')).map(row => row.id),['4']);
  await api(3,'/tasks',403);
  assert.equal((await api(4,'/tasks')).length,1);
  assert.deepEqual(await api(3,'/tasks/assignable-users'),[]);
  assert.deepEqual((await api(4,'/tasks/assignable-users')).map(row => row.id),['4']);
  await grant('user/3', { 'leads.read':null, 'leads.assign':null, 'tasks.read':null, 'tasks.assign':null });
  assert.equal((await api(3,'/leads')).length,1);
  assert.equal((await api(3,'/tasks')).length,1);
  await api(3,'/access/teams',403,'POST',team);
  await api(3,'/access/permissions/user/3',403,'PUT',{'leads.read':'ALL'});
  await grant('role/sales_head', {'leads.read':'TEAM','tasks.read':'TEAM','tasks.assign':'TEAM','leads.assign':'TEAM'});
  await pool.query(migration);
  assert.equal((await api(6,'/leads')).length,0);
  assert.equal((await api(2,'/leads')).length,1);
  await api(3,'/access',403);
  const first = await api(1,'/access/teams',200,'POST',{...team,allocated_by:7});
  assert.deepEqual((await api(1,'/access')).allocations,[]);
  assert.equal((await api(7,'/access')).allocations[0].allocated_by,'1');
  await api(7,'/access/teams/'+first.id,200,'PUT',{...first,name:'Renamed'});
  await pool.query('UPDATE team_members SET allocated_by=NULL');
  await pool.query(allocationMigration);
  assert.equal((await api(7,'/access')).allocations[0].allocated_by,'1');
  const extra = await api(7,'/access/teams',200,'POST',{...team,name:'Extra',members:[4]});
  const [badge] = (await api(1,'/access')).allocations;
  assert.equal(badge.admin_name,'Other Admin');
  assert.equal(badge.user_id,'4');
  await api(1,'/access/teams/'+extra.id,200,'PUT',{...extra,members:[]});
  assert.deepEqual((await api(1,'/access')).allocations,[]);
  const second = await api(1,'/access/teams',200,'POST',{...team,name:'West',members:[3,4]});
  assert.equal((await api(2,'/leads')).length,3);
  assert.equal((await api(2,'/tasks')).length,2);
  assert.equal((await api(2,'/leads/assignable-users')).length,3);
  assert.equal((await api(2,'/tasks/assignable-users')).length,3);
  for (const url of ['/notifications','/meetings','/customers','/quotations','/estimation','/changes','/erp/handovers']) await api(2,url);
  await pool.query(`INSERT INTO user_notifications(recipient_user_id,recipient_name,title,body,category,link_type,metadata)
    VALUES (2,'Head','Review','999 visits','task_planning_review','task_planning','{"visits":999}')`);
  const [review] = await api(2,'/notifications');
  assert.doesNotMatch(review.body,/999/);
  assert.equal(review.metadata.visits,undefined);
  const log = await api(2,'/logs?limit=1&q=Company');
  assert.equal(log.total,3);
  assert.equal(log.items.length,1);
  assert.equal((await api(2,'/logs?q=Company5')).total,0);
  const activityMigration = fs.readFileSync(path.join(__dirname, '../migrations/043_customer_creation_activity.sql'), 'utf8');
  await pool.query(activityMigration);
  const company = {
    company_name: 'Future Visits Ltd', contact_person_name: 'Buyer', contact_person_email: 'buyer@example.com',
    contact_person_phone: '9876543210', billing_address: 'Plot 12', country: 'India', state: 'Maharashtra',
    district: 'Pune', city: 'Pune', pincode: '411001', segment: 'Industry', region: 'Pune',
  };
  const added = await api(3,'/customers/quick-create',201,'POST',company);
  await api(3,'/customers/quick-create',409,'POST',company);
  const addedLog = await api(2,'/logs?type=customer_created');
  assert.equal(addedLog.total,1);
  assert.equal(addedLog.items[0].company_name,company.company_name);
  assert.equal(String(addedLog.items[0].actor_user_id),'3');
  assert.equal(addedLog.items[0].metadata.customer_id,added.id);
  assert.equal((await api(6,'/logs?type=customer_created')).total,0);
  const linkedQuote = (await pool.query(`INSERT INTO quotations
    (quotation_number,lead_id,company_name,billing_name,billing_address)
    VALUES ('LINK-001',4,'Company5','Customer','Address') RETURNING id`)).rows[0];
  assert.equal((await api(5,'/quotations/'+linkedQuote.id)).quotation_number,'LINK-001');
  await api(2,'/quotations/'+linkedQuote.id,404);
  await api(2,'/leads/4/activities',404);
  await api(2,'/leads/4',404);
  await api(2,'/tasks/3',404);
  assert.equal((await api(2,'/leads/2')).company_name,'Company3');
  assert.equal((await api(2,'/tasks/1')).company_name,'Company3');
  await api(2,'/leads/update-lead/2',403,'PUT',{sales_owner_id:5});
  await api(2,'/tasks/3/status',404,'PATCH',{status:'cancelled'});
  const visit = { customer_id:1,location:'City',reason_for_visit:'Visit',meeting_at:'2099-01-01',assigned_to_user_id:5 };
  await api(2,'/tasks/1',403,'PUT',visit);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await api(2,'/tasks/export',200,'POST',{task_ids:[1,2,3]}));
  assert.equal(book.worksheets[0].rowCount,3);
  await grant('user/2',{'leads.assign':'ALL'});
  const source = (await api(2,'/leads')).find(item => item.id === 3);
  const moved = await api(2,'/leads/update-lead/3',200,'PUT',{
    ...source, sales_owner_id:5, enquiry_date:'2026-01-01', project_name:'West', enquiry_product:'Panel',
  });
  assert.deepEqual(moved,{id:3,out_of_scope:true});
  assert.equal((await api(2,'/leads')).length,2);
  assert.equal((await api(5,'/leads')).length,2);
  await api(2,'/leads/update-lead/3',404,'PUT',{sales_owner_id:2});
  await grant('user/2',{'tasks.assign':'ALL','leads.read':'NONE'});
  assert.equal((await api(2,'/access/me'))['leads.read'].source,'override');
  await api(2,'/leads',403);
  assert.equal((await api(2,'/tasks/1',200,'PUT',visit)).out_of_scope,true);
  assert.equal((await api(2,'/tasks')).length,1);
  await grant('user/2',{'leads.read':null,'tasks.read':'NONE'});
  await api(2,'/tasks',403);
  await api(2,'/tasks/export',403,'POST',{task_ids:[1]});
  assert.equal((await api(2,'/tasks',201,'POST',visit)).out_of_scope,true);
  await grant('user/2',{'tasks.read':null});
  await grant('user/3',{'tasks.assign':'NONE'});
  await api(3,'/tasks',403,'POST',{...visit,assigned_to_user_id:3});
  assert.deepEqual(await api(3,'/tasks/assignable-users'),[]);
  await grant('user/3',{'tasks.assign':null});
  assert.equal(String((await api(3,'/tasks',201,'POST',{...visit,assigned_to_user_id:3})).assigned_to_user_id),'3');
  assert.equal((await api(2,'/access/me'))['leads.read'].source,'role');
  await api(1,'/access/teams/'+second.id,200,'PUT',{...second,is_active:false});
  assert.equal((await api(2,'/leads')).length,2);
  await pool.query('UPDATE users SET is_active=false WHERE id=3');
  await api(3,'/leads',401);
  assert.equal((await api(2,'/leads')).length,1);
  assert.equal((await api(2,'/tasks/assignable-users')).length,4);
  assert.equal((await pool.query("SELECT * FROM access_audit WHERE entity='task_assignment'")).rowCount,1);

  const targets = await api(2,'/tasks/assignable-users');
  assert.deepEqual(targets.map(person => String(person.id)).sort(), ['2','4','5','6']);
  const assignedPeer = await api(2,'/tasks',201,'POST',{...visit,assigned_to_user_id:6});
  assert.equal(String(assignedPeer.assigned_to_user_id),'6');
  assert.equal((await api(6,'/tasks/'+assignedPeer.id)).view_only,false);
  // A peer's task delegated to an engineer remains visible outside the viewer's team.
  assert.equal((await api(6,'/tasks/1')).view_only,true);
  assert.ok((await api(6,'/tasks')).some(row => Number(row.id) === 1 && row.view_only));
  await api(6,'/tasks/1/status',404,'PATCH',{status:'cancelled'});
  assert.deepEqual((await api(6,'/tasks/assignable-users')).map(row => String(row.id)), ['6']);
  await api(6,'/tasks',403,'POST',{...visit,assigned_to_user_id:2});
  const ownVisit = await api(6,'/tasks',201,'POST',{...visit,assigned_to_user_id:6});
  assert.equal(String(ownVisit.assigned_to_user_id),'6');
  assert.equal(ownVisit.view_only,false);
  const peerVisit = (await api(2,'/tasks')).find(task => task.id === ownVisit.id);
  assert.equal(peerVisit.view_only,true);
  assert.equal((await api(2,'/tasks/'+ownVisit.id)).view_only,true);
  await api(2,'/tasks/'+ownVisit.id+'/status',404,'PATCH',{status:'cancelled'});
  await api(4,'/tasks/'+ownVisit.id,404);
  await grant('user/2',{'tasks.read':'SELF'});
  await api(2,'/tasks/'+ownVisit.id,404);
  await grant('user/2',{'tasks.read':null});

  const departments = fs.readFileSync(path.join(__dirname, '../migrations/037_role_departments.sql'), 'utf8');
  await pool.query(departments);
  await pool.query(departments);
  assert.equal((await api(1,'/access')).estimationReady,false);
  const estimationAccess = fs.readFileSync(path.join(__dirname, '../migrations/038_estimation_access.sql'), 'utf8');
  await pool.query(estimationAccess);
  await pool.query(estimationAccess);
  const settings = await api(1,'/access');
  for (const role of ['estimation_head','estimation_manager','estimation_engineer']) {
    assert.ok(settings.roles.includes(role));
    assert.equal(settings.defaults.filter(row => row.role === role).length,4);
  }
  await api(1,'/access/roles',400,'POST',roleInput);
  const createRole = (department, permissions, status = 201) =>
    api(1,'/access/roles',status,'POST',{name:department+' coordinator', department, permissions});
  await createRole('sales', {'estimation.read':'ALL'},400);
  await createRole('estimation', {'tasks.assign':'ALL'},400);
  const sales = await createRole('sales',{});
  assert.equal(sales.base_role,'sales_engineer');
  const estimator = await createRole('estimation', {'estimation.read':'ALL','estimation.assign':'SELF'});
  const combined = await createRole('presales', {'estimation.read':'ALL','tasks.read':'TEAM'});
  assert.equal((await api(1,'/access')).defaults.filter(row => row.role === combined.role_key).length,6);
  await api(1,'/access/permissions/role/'+estimator.role_key,400,'PUT',{'leads.read':'ALL'});
  await api(1,'/auth/users/4',200,'PUT',{role:estimator.role_key,is_active:true});
  await api(1,'/auth/users/5',200,'PUT',{role:combined.role_key,is_active:true});
  await api(1,'/access/permissions/user/4',400,'PUT',{'tasks.read':'ALL'});
  assert.equal((await api(5,'/access/me'))['estimation.read'].scope,'ALL');
  assert.deepEqual((await api(4,'/access/estimation-targets')).map(row => String(row.id)),['4']);
  const request = (await pool.query("INSERT INTO estimation_requests(lead_id,requested_by_name) VALUES(1,'Sales') RETURNING id")).rows[0];
  const url = '/estimation/'+request.id;
  await api(5,url);
  await api(5,url+'/assign',403,'POST',{engineer_id:4});
  await api(4,url+'/assign',403,'POST',{engineer_id:5});
  await api(4,url+'/assign',200,'POST',{engineer_id:4});
  await grant('user/4',{'estimation.read':'SELF'});
  assert.ok((await api(4,'/estimation')).some(row => row.id === request.id));
  await grant('user/4',{'estimation.read':'NONE'});
  assert.deepEqual(await api(4,'/estimation'),[]);
  await api(4,url,404);
  await grant('user/4',{'estimation.read':null});
  await api(4,url);
  await api(1,'/auth/users/4',200,'PUT',{role:'estimation_engineer'});
  assert.equal((await api(4,'/access/me'))['estimation.read'].scope,'SELF');
  assert.equal((await api(4,url)).can_view_frontsheet,false);
  await api(4,url+'/po',403);
  await api(4,url+'/po/pdf',403);
  await grant('role/estimation_engineer',{'frontsheet.read':'SELF','reports.read':'SELF'});
  await pool.query(estimationAccess);
  const own = await api(4,url);
  assert.equal(own.can_view_frontsheet,true);
  assert.equal(own.can_view_reports,true);
  await api(1,'/auth/users/5',200,'PUT',{role:'estimation_head'});
  assert.equal((await api(5,url)).can_view_frontsheet,true);
  await grant('user/5',{'frontsheet.read':'NONE','reports.read':'SELF','estimation.assign':'NONE'});
  const limited = await api(5,url);
  assert.equal(limited.can_view_reports,false);
  assert.equal(limited.can_view_frontsheet,false);
  assert.ok(!('po_sales_data' in limited));
  await api(5,url+'/po/estimation',403,'POST',{});
  await api(5,url+'/assign',403,'POST',{engineer_id:4});
  await api(1,'/access/teams',200,'POST',{name:'Estimators',department:'Estimation',manager_id:5,members:[4],is_active:true});
  await grant('user/5',{'frontsheet.read':'TEAM','reports.read':'TEAM'});
  const teamRequest = await api(5,url);
  assert.equal(teamRequest.can_view_frontsheet,true);
  assert.equal(teamRequest.can_view_reports,true);
  // Cross-team sales details are only available in the dashboard projection.
  await grant('user/2', { 'leads.read': 'ALL' });
  await pool.query(`INSERT INTO estimation_requests(lead_id,requested_by_name,assigned_engineer_id)
    VALUES(4,'Other team',4);
    INSERT INTO lead_activities(lead_id,content,actor_user_id,actor_name)
    VALUES (1,'Visible estimate',4,'Estimator'), (4,'Outside estimate',4,'Estimator'),
           (1,'Other head activity',6,'Other head')`);
  const matrix = await api(2,'/estimation');
  assert.equal(matrix.find(row => row.lead_id === 1).in_sales_team,true);
  assert.equal(matrix.find(row => row.lead_id === 4).in_sales_team,false);
  assert.equal(matrix.find(row => row.lead_id === 4).assigned_engineer_name, 'Employee4');
  const full = await api(2,'/estimation?performance=1');
  assert.deepEqual(full.additionalPerformance, []);
  await grant('user/2', { 'leads.read': 'TEAM' });
  const scoped = await api(2,'/estimation?performance=1');
  assert.ok(!scoped.requests.some(row => row.lead_id === 4));
  assert.ok(scoped.additionalPerformance.some(row => Number(row.assigned_engineer_id) === 4));
  assert.ok(scoped.additionalPerformance.some(row => row.assigned_engineer_name === 'Employee4'));
  assert.equal(scoped.requests.length + scoped.additionalPerformance.length, full.requests.length);
  for (const row of scoped.additionalPerformance) {
    for (const field of ['id', 'lead_id', 'company_name', 'project_name', 'quotation_total', 'contact_person_email']) {
      assert.ok(!(field in row));
    }
  }
  await grant('user/2', { 'leads.read': 'ALL' });
  const trail = '/logs?scope=team_dashboard&team=estimation&actor_id=4';
  const overview = await api(2,trail);
  assert.ok(overview.items.some(row => row.content === 'Visible estimate'));
  assert.ok(overview.items.some(row => row.content === 'Outside estimate'));
  assert.ok((await api(2,trail+'&lead_id=4')).items.some(row => row.content === 'Outside estimate'));
  const estimationDetails = scoped.additionalPerformance.find(row => row.estimation_details?.lead_id === 4).estimation_details;
  assert.ok(estimationDetails.company_name);
  assert.ok(!('contact_person_email' in estimationDetails || 'po_sales_data' in estimationDetails || 'quotation_total' in estimationDetails));
  const project = await api(2,trail+'&lead_id=1');
  assert.ok(project.items.some(row => row.content === 'Visible estimate'));
  assert.ok(project.items.some(row => row.content === 'Other head activity'));
  await api(2,'/logs?scope=team_dashboard&team=sales&actor_id=6&lead_id=4',403);
  // A Sales Head with ALL and one with TEAM see the same sales enquiry and history.
  await pool.query(`UPDATE users SET is_active=TRUE WHERE id=3;
    UPDATE estimation_requests SET sales_owner_id=3, sales_owner_name='Employee3',
      project_name='Shared project' WHERE lead_id=4;
    INSERT INTO lead_activities(lead_id,content,actor_user_id,actor_name)
    VALUES (4,'Engineer visit',3,'Employee3'), (4,'Private head note',2,'Employee2'),
           (4,'Legacy head note',NULL,'Employee2'), (4,'Second head note',6,'Employee6')`);
  const sellerTrail = '/logs?scope=team_dashboard&team=sales&actor_id=3';
  for (const viewer of [2,6]) {
    const peer = viewer === 2 ? 6 : 2;
    const peerHistory = await api(viewer,'/logs?scope=team_dashboard&team=sales&actor_id='+peer);
    assert.ok(peerHistory.items.some(item => item.content === (peer === 6 ? 'Second head note' : 'Private head note')));
    assert.ok(peerHistory.items.every(item => Number(item.actor_user_id) === peer));
    const dashboard = await api(viewer,'/estimation?performance=1');
    const enquiry = dashboard.requests.find(row => row.lead_id === 4)
      || dashboard.additionalPerformance.find(row => row.sales_owner_id == 3).sales_details;
    assert.equal(enquiry.project_name, 'Shared project');
    assert.equal(enquiry.lead_id, 4);
    const engineerHistory = await api(viewer,trail);
    assert.ok(engineerHistory.items.some(item => item.content === 'Outside estimate'));
    assert.ok(engineerHistory.items.every(item => Number(item.actor_user_id) === 4));
    const engineerProject = await api(viewer,trail+'&lead_id=4');
    assert.ok(engineerProject.items.some(item => item.content === 'Outside estimate'));
    assert.ok(engineerProject.items.some(item => item.content === (viewer === 6 ? 'Private head note' : 'Second head note')));
    assert.ok(engineerProject.items.some(item => item.content === 'Legacy head note'));
    await api(viewer,trail+'&lead_id=3',403);
    const history = await api(viewer,sellerTrail);
    assert.ok(history.items.some(item => item.content === 'Engineer visit'));
    assert.ok(history.items.every(item => Number(item.actor_user_id) === 3));
    const details = await api(viewer,sellerTrail+'&lead_id=4');
    assert.ok(details.items.some(item => item.content === 'Engineer visit'));
    assert.ok(details.items.some(item => item.content === (viewer === 6 ? 'Private head note' : 'Second head note')));
    assert.ok(details.items.some(item => item.content === 'Legacy head note'));
    await api(viewer,sellerTrail+'&lead_id=1',403);
  }
  const standalone = (await pool.query(`INSERT INTO leads(company_name,contact_person_name,contact_person_email,contact_person_phone,enquiry_date,lead_status,sales_owner_id,assigned_to,customer_id)
    VALUES('Standalone','Contact','standalone@example.com','9999999999',CURRENT_DATE,'New',3,'Employee3',1) RETURNING id`)).rows[0];
  await api(2,sellerTrail+'&lead_id='+standalone.id);
  await api(6,sellerTrail+'&lead_id='+standalone.id,403);
  const restricted = await api(6,'/estimation?performance=1');
  const salesDetails = restricted.additionalPerformance.find(row => row.sales_owner_id == 3).sales_details;
  assert.ok(!('contact_person_email' in salesDetails || 'po_sales_data' in salesDetails));
  assert.ok(!restricted.requests.some(row => row.lead_id === 4));
  assert.ok(!(await api(6,'/estimation')).some(row => row.lead_id === 4));
  assert.ok(!(await api(6,'/logs')).items.some(item => item.content === 'Engineer visit'));
  await api(6,'/logs?scope=team_dashboard&team=estimation&actor_id=2',403);
  await api(6,'/logs?scope=team_dashboard&team=sales&actor_id=4',403);
  const sheet = (await pool.query(`INSERT INTO po_closure_sheets(estimation_request_id,lead_id,status)
    VALUES($1,1,'submitted_to_estimation') RETURNING id`, [request.id])).rows[0];
  await pool.query("UPDATE estimation_requests SET po_closure_sheet_id=$1,status='po_submitted_to_estimation' WHERE id=$2", [sheet.id, request.id]);
  const saveUrl = url + '/po/estimation';
  const original = await api(5, saveUrl, 200, 'POST', {
    workflow_action: 'finalize', estimation_data: { hod_approval: '  Printed Name  ', estimator_name: 'Engineer' },
  });
  assert.equal(original.estimation_data.hod_approval, 'Printed Name');
  const correction = { workflow_action: 'correct_head_name', previous: 'Printed Name', hod_approval: 'New Name', estimation_data: {} };
  await api(4, saveUrl, 403, 'POST', correction);
  await api(5, saveUrl, 400, 'POST', { ...correction, hod_approval: ' ' });
  const corrected = await api(5, saveUrl, 200, 'POST', correction);
  assert.deepEqual(corrected.estimation_data, { ...original.estimation_data, hod_approval: 'New Name' });
  assert.equal(corrected.head_approved_at, original.head_approved_at);
  assert.equal(corrected.head_approved_by_name, original.head_approved_by_name);
  assert.equal((await api(5, url)).po_estimation_data.hod_approval, 'New Name');
  await api(5, saveUrl, 409, 'POST', correction);
  assert.equal((await pool.query("SELECT actor_user_id::text AS actor_user_id FROM lead_activities WHERE metadata->>'event'='frontsheet_head_name_corrected'")).rows[0].actor_user_id, '5');
  const deleteUrl = url + '/po/' + sheet.id;
  await api(4, deleteUrl, 403, 'DELETE');
  await api(5, url + '/po/99999', 409, 'DELETE');
  await api(5, deleteUrl, 200, 'DELETE');
  const reopened = await api(5, url);
  assert.equal(reopened.status, 'client_approved');
  assert.equal(reopened.po_closure_sheet_id, null);
  assert.equal((await pool.query('SELECT id FROM po_closure_sheets WHERE id=$1', [sheet.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT id FROM lead_activities WHERE metadata->>'event'='frontsheet_deleted' AND actor_user_id=5")).rowCount, 1);
  await api(5, deleteUrl, 409, 'DELETE');
  const standardQuote = (await pool.query(`INSERT INTO quotations
    (quotation_number, lead_id, company_name, billing_name, billing_address, total_amount, gst_amount, gst_rate)
    VALUES ('FRONT-001',1,'Company','Client','Address',983412,150012,18) RETURNING id`)).rows[0];
  await pool.query("UPDATE estimation_requests SET quotation_id=$1, project_name='Project' WHERE id=$2", [standardQuote.id, request.id]);
  const submitted = await api(1,url+'/po/sales',200,'POST',{
    format_version: 2, po_number: 'PO-987', po_date: '2026-10-15', basic_value: 1,
    drawing_percent: 10, dispatch_percent: 15, commissioning_percent: 10, balance_percent: 99,
    transportation_scope: 'Customer Scope', transportation: '12315',
  });
  assert.equal(Number(submitted.sales_data.basic_value), 833400);
  assert.equal(submitted.sales_data.balance_percent, 65);
  assert.equal(submitted.sales_data.drawing_amount, 83340);
  assert.equal(submitted.sales_data.transportation, '12315');
  const finalized = await api(5, saveUrl, 200, 'POST', {
    sales_data: submitted.sales_data, workflow_action: 'finalize',
    estimation_data: { basic_without_margin: 625677.02, transportation_charges: 12315,
      liaisoning: 25000, packing_charges: 75000, overhead_percent: 2, net_margin_percent: 8,
      total_expenses: 0, net_margin_amount: 0, estimator_name: 'Engineer' },
  });
  assert.equal(finalized.estimation_data.total_expenses, 737992.02);
  assert.equal(finalized.estimation_data.overhead_amount, 14759.84);
  assert.equal(finalized.estimation_data.net_margin_amount, 66672);
  assert.equal((await api(5,url)).po_sales_data.format_version, 2);
  assert.equal(Buffer.from(await api(5,url+'/po/pdf')).subarray(0,5).toString(), '%PDF-');
  await grant('user/5',{'estimation.read':'NONE'});
  await api(5,url,404);
});
