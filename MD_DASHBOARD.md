# MD dashboard

Open **Dashboard → Executive** at `/dashboard` as Admin. **Operations** contains the original widgets. The dedicated `/md-dashboard` route shares the same personal layout. Configure executive widget availability in **Masters → Dashboard visibility by role → Admin**. The first seven are initially enabled. Newly enabled widgets appear after existing widgets, preserving personal order and width. Personal removals persist until the widget is re-enabled in Masters. Older saved layouts retain their positions and widths and show all enabled widgets once because they did not record intentional removals. Access follows the CRM's existing MD approval authority, limited to built-in Admin accounts with ALL lead read access and no custom role. Confirm this audience before rollout. There is no separate MD identity in this CRM.

## Rollout

Apply `migrations/044_md_dashboard.sql` followed by `migrations/045_md_dashboard_grants.sql` as the table owner after the CRM schema and access migrations. The migration adds monthly individual targets, user layouts, audit events, lead status history, frontsheet stage entry times and optional planning dates. Thresholds live in the existing system settings. The migration does not seed financial data. Deploy both repositories together after approval.

Use the gear button to enter monthly personal targets and configure thresholds. Blank optional thresholds disable the associated checks. The default amber and green achievement levels are 80% and 100%. Review labels never initiate approval. Set expected closing and estimation due dates through a project detail dialog. Missing historical dates require source records to resolve.

## Reporting definitions to confirm

- Calendar dates use India time. This month, last month, quarter and April–March financial year select whole calendar periods. A custom range includes both endpoints. Comparisons use the preceding calendar period or preceding equal number of days. Monthly orders show the financial year containing the end date.
- Team membership uses current active teams managed by sales heads. Heads own their personal results. People reporting to multiple different active heads are unallocated. Historical transfers are not reconstructed. Confirm how to attribute shared engineers.
- Targets sum monthly assignments, including heads, once per person. A missing required month or partial-month range has no achievement rate. Zero targets have no rate. Check historical staffing when comparing older targets.
- Each lead contributes once. Value uses frontsheet basic value when available, otherwise current quotation final price, total amount or uploaded quote. Confirm the preferred tax basis when basic value is missing. Amounts are aggregated in integer paise. Unknown amounts are excluded from known sums. Quotation volume counts the first recorded send per lead, including superseded revisions, using the current revision for value.
- Won means confirmed or accepted and neither lost nor dropped. Order dates use confirmation, recorded acceptance or PO date. Status transitions use recorded history and recognized system events. Missing outcome dates are excluded from period figures. Win rate is won divided by won plus lost. Average margin is the arithmetic mean of recorded net margin percentages on approved or finalized won frontsheets. Confirm whether value weighting is preferred.
- Pipeline includes hold. Purchase classification alone never indicates a PO. PO workflows and submitted handovers are operational stages only. Current approvals and current opportunities ignore the reporting dates. Estimation uses the latest request per lead assigned during the selected period, excluding cancelled, discarded, dropped and PO work. Overdue is outstanding work past an entered due date.
- Loss reasons come from Masters and historical records. Configure Price, Delivery, Not Approved and Other in Masters where required. Existing categories are preserved. Territory uses customer region then billing state. Products use enquiry product or proportional quotation line amounts for multi-line orders. Line descriptions may require reconciliation to product codes. A customer with a prior dated win before the order day is repeat. Missing customer identifiers are unknown.
- Reminders notify active Estimation Heads once per sheet per Indian calendar day. Clarifications go to the approval requester with Estimation Head fallback. Existing approval and rejection services retain their usual activity history. Confirm the reminder cadence and recipients.

## API and implementation inventory

All routes use the authenticated CRM API under `/dashboard/md`. Read endpoints include `config`, `summary`, `alert`, `approvals`, `watch`, `details` and each of the eight widget keys below without its `md_` prefix. Filters include `startDate`, `endDate`, `teamId`, `engineerId` and section-specific paging, search and sorting. A short-lived server snapshot coalesces concurrent reads for up to 15 seconds. Refresh and dashboard writes invalidate it. PUT `layout` saves only configurable widgets. POST actions are `refresh`, `approve`, `ask`, `reject`, `remind`, `target`, `rules` and `dates`.

The catalogue registers `md_sales_team_comparison`, `md_pipeline_by_stage`, `md_monthly_orders_target`, `md_live_deals`, `md_estimation_performance`, `md_loss_analysis`, `md_sales_distribution` and the optional `md_outcome_summary`. The fixed header, alert, KPIs, queue and watch list stay outside the saved layout. CRM routing, navigation, widget catalogue, API client, date formatting, access middleware, legacy owner resolution, notifications and approval services are reused. The CRM has no general resizable grid or chart package. The MD page uses native drag events, CSS Grid, HTML bars and responsive SVG.

| Repository | Added | Changed |
| --- | --- | --- |
| VIVID_FRONTEND | src/components/pages/MdDashboard.jsx, MdWidgets.jsx, mdCommon.jsx, mdDashboard.css, src/mdCurrency.js, test/md-dashboard.test.js | src/api.js, src/appShared.js, src/components/app/useVividWorkspace.js, src/components/layout/AppShell.jsx, src/components/pages/MastersPage.jsx, WorkspacePage.jsx |
| vivid_backend | migrations/044_md_dashboard.sql, migrations/045_md_dashboard_grants.sql, routes/mdDashboard.js, services/mdSnapshot.js, services/mdReport.js, test/md-report.test.js, test/md.integration.test.js, MD_DASHBOARD.md | index.js, services/estimationService.js |

## Verification

Run the frontend build with `npm run build` and run each frontend test with Node. Run backend `npm test`. The database integration test requires a disposable local PostgreSQL socket under /tmp/vivid-test.* on port 55491 and the ACCESS_TEST_SOCKET environment variable. It creates and removes a private schema. Neither project provides a lint script.
