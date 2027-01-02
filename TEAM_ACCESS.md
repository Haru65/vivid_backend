# Team access rollout

## Before deployment

The existing CRM schema represents a single business database. No tenant or organization key was found. Confirm this boundary and review the actual schema before rollout. Do not use ALL across multiple organizations sharing a database. Department is descriptive text following users.department. The existing manager_id reporting relationship stays independent.

1. Back up the database and record the current backend and frontend revisions. Test the release on a restored staging copy. Confirm users, leads and visit_tasks exist with the ownership columns from config/db_schema.js.
2. Review name-only leads and ambiguous matches. Only unique matches are captured once in legacy_lead_owners. Later profile renames cannot claim those leads. Existing leads are unchanged. Review the remaining records with the customer.
3. Apply migrations 033 through 038 in order as the table owner before restarting the new backend. Index creation can block writes, so schedule a maintenance window. Migration 035 targets the local application role vivid in public. Verify the role and schema before applying it elsewhere. It grants insert-only access to the audit table and keeps ownership with the migration role.
4. Deploy the backend and the matching Vite build together. Verify an administrator can load Admin Settings, create teams, select role defaults and save employee overrides. Check the resulting lists and exports using representative active sessions.

Run from vivid_backend against staging with an explicitly selected database.

```sh
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/033_team_based_access_control.sql
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/034_team_member_allocations.sql
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/035_access_control_grants.sql
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/036_custom_access_roles.sql
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/037_role_departments.sql
psql -X -v ON_ERROR_STOP=1 "$STAGING_DATABASE_URL" -f migrations/038_estimation_access.sql
```

Review unresolved ownership after migration.

```sql
SELECT l.id, l.assigned_to
FROM leads l LEFT JOIN legacy_lead_owners o ON o.lead_id=l.id
WHERE l.sales_owner_id IS NULL AND o.user_id IS NULL;
```

## Permission behavior

The four keys are leads.read, leads.assign, tasks.read and tasks.assign. Each authenticated workspace request resolves user overrides first, then role defaults, then NONE. An explicit NONE wins. The UI refreshes on window focus and after local access changes. There is no push revocation of data already displayed.

ALL uses the existing workspace boundary. TEAM includes self and active members of active teams the user manages. SELF uses the authenticated ID. NONE denies reads or yields zero assignment choices. Assignments always require active, eligible targets. Sales engineers, salespeople and Presales can receive tasks and leads. Sales Heads can also receive leads and may assign tasks to themselves or other active Sales Heads within their assignment scope. Existing edit, deletion, GPS and approval checks still apply. Assigning outside the read scope returns only id and out_of_scope. A Sales Head with TEAM read access can also view visits assigned to, created by or assigned by another Sales Head. These visits are read-only outside the managed team. Otherwise task ownership falls back to the creator when the assignee is missing, except for the migrated rules below.

Admin, Sales Head and Presales start with ALL, subject to existing eligibility rules. Sales Engineer and Salesperson start with SELF. Sales Head and Presales retain their historical creator/assignee task filters until tasks.read is explicitly configured. Saving other keys leaves this compatibility flag intact. Explicit ALL for tasks.read removes the historical restriction and may expand access. Review it before saving. Estimation and ERP retain their separate workflow roles. Assign a replacement manager before permanently deleting a manager account.

Confirm unassigned leads (currently ALL only), mandatory assignment on creation, handling of legacy task creators, and the final customer matrix before rollout. Create teams before selecting TEAM. No managed team means self only. Review overrides when changing a user's role.

## API

Use the existing bearer token and API base URL. The server derives identity and role from authenticated user records.

| Method and path | Behavior |
| --- | --- |
| POST /access/roles | Admin creates a named sales role with name, base_role and optional permissions. Returns the generated role_key. |
| GET /access/me | Effective scopes, source and legacy flags |
| GET /access | Admin team details, permissions, overrides and supported options |
| POST /access/teams | Admin creates a team with name, department, manager_id, members (user IDs) and is_active |
| PUT /access/teams/:id | Admin replaces the team's settings and membership |
| PUT /access/permissions/role/:role | Admin saves supplied keys only, for example `{"leads.read":"TEAM"}` |
| PUT /access/permissions/user/:id | Admin sets an override or removes it using `{"tasks.assign":null}` |
| GET /leads/assignable-users and /tasks/assignable-users | Eligible targets for each assignment operation |
| GET /leads/:id and /tasks/:id | Scoped details. Hidden records return 404 |
| GET /leads and /tasks | Scoped source data for listings, filters, calendar and dashboard |
| POST /tasks/export | Only authorized task IDs enter the spreadsheet |

Use the existing create and update endpoints with sales_owner_id or assigned_to_user_id. Unauthorized targets return 403. Team, role, override and ownership changes are recorded in access_audit with before and after values. Lead activity history remains in place.

## Verification and rollback

Run npm test in vivid_backend. The database suites are opt-in. Use a disposable PostgreSQL database with a private socket named /tmp/vivid-test.XXXXXX on port 55491, database postgres and the current OS user. Set DATABASE_URL to that same isolated database for the lead change suite. Never point the tests at production.

```sh
ACCESS_TEST_SOCKET="$PGHOST" RUN_LEAD_CHANGE_DB_TEST=1 node --test test/*integration.test.js
cd ../VIVID_FRONTEND
node --test test/access-ui.test.js
npm run build
```

If the migration fails, its transaction rolls back. For application rollback, restrict traffic, restore both prior builds together and retain all additive tables and audit history. Prior versions ignore the new restrictions and may show more records. Verify permissions before reopening access. Reassignments already made remain valid business changes. Review access_audit for any corrections. Do not drop tables or restore an old data snapshot over new CRM transactions.


## Masters team directory

Admins can open Masters → Teams to manage memberships. Use Masters → User access to search users and edit CRM-wide roles. Save role is independent of Save team. Each active membership stores the authenticated administrator who added it. Other administrators see the allocator's name next to the user, once per distinct administrator. Your own allocations, inactive teams and unknown allocators show no badge. Removing a member clears that allocation. Migration 034 recovers existing allocations from team audit entries where possible.

In Masters → User access, select Edit access beside an eligible user. Save user access updates only that account. The directory highlights custom permissions in blue. Use the access filter to find users with custom permissions. Masters → Role defaults controls inherited permissions. Inherit restores the selected role default, and Use role defaults for all resets all displayed actions after saving. Edit role changes the CRM-wide role separately.


## Department roles

In Masters → Role defaults choose Create role, enter a unique name and select a department. Each permission starts at None. Changing departments clears the draft permissions. After saving, assign the role in User access → Edit role or Admin Settings.

| Department | Workflow | Configurable access |
| --- | --- | --- |
| Sales | Sales Engineer | View and assign leads and tasks |
| Estimation | Estimation Engineer | View requests, assign engineers, view frontsheets and reports |
| Presales | Presales | Sales controls, estimation requests and assignment |

Migration 037 preserves existing roles. Estimation visibility for new roles follows the assigned engineer for Estimation and the sales owner for Presales. All includes records without an owner. Assignment requires a visible request and an active estimation engineer or manager in scope. Presales users cannot assign estimation work to themselves. Preparation, approvals and sales actions retain their workflow checks. Overrides apply only to keys supported by the current role.

Migration 036 adds access_roles and a nullable users.access_role. The original users.role continues to drive workflow checks. The database enforces the workflow and custom role pairing. Existing individual overrides take priority. Switching to a built-in role clears the custom role assignment. The migration grants SELECT and INSERT on access_roles to vivid if present. Use equivalent grants for a different deployment account. Before rolling back the backend, restrict access for users with custom roles because old versions use the base workflow's defaults.

## Estimation access

Migration 038 adds these built-in defaults in Masters → Role defaults. User access supports individual overrides.

| Role | Requests | Assignment targets | Frontsheets and PDFs | Reports |
| --- | --- | --- | --- | --- |
| Estimation Head | All | All | All | All |
| Estimation Manager | All | All | None | None |
| Estimation Engineer | Self | None | None | None |

Frontsheets and reports are limited to visible requests, then filtered by assigned engineer. Team includes the user and members of active teams they manage. Engineers do not see pending sales revision requests until review. Frontsheet access now also governs PDF downloads previously available to contributors. Only the Head and Admin can finalize a frontsheet. Admin retains the optional approval decision.

Reports are calculated in the browser from visible records. The Reports setting controls the page and which records feed its exports. The underlying estimation queue and standalone Quotations page retain their own access rules.
