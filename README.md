# EOD Task Management API

Standalone Express service for the EOD workspace. It owns Better Auth, MySQL queries and transactions, shift processing, report generation, and SMTP delivery.

## API and access

Next.js reads and writes workspace data over HTTP. Browser sign-in and sign-out go through the frontend's same-origin auth proxy to Express. Scheduled jobs run directly in the backend project.

| Functionality | Routes | Required access |
| --- | --- | --- |
| Health check | `GET /health` | No session. Checks that Express responds. |
| Readiness check | `GET /ready` | No session. Returns 200 when MySQL and the required schema are available, otherwise 503. |
| Authentication | `/api/auth/*` | Better Auth applies its own session and registration rules. |
| Current shift and sync | `GET /api/workspace/shifts/current`, `POST /api/workspace/shifts/sync` | Operator or admin |
| Tasks, checklists, statuses, notes, follow-up, and removal | `GET /api/workspace/tasks`, `GET /api/workspace/tasks/assignees`, `POST /api/workspace/tasks`, `POST /api/workspace/tasks/{checklist,status,notes,follow-up,remove}` | Operator or admin |
| History, activity, and handovers | `GET /api/workspace/{task-history,recent-activity,handovers}` | Operator or admin |
| Shift reports and delivery | `GET /api/workspace/reports`, `GET /api/workspace/reports/{delivery,snapshot,file}`, `POST /api/workspace/reports/send` | Operator or admin |
| Review uncertain report deliveries | `POST /api/workspace/reports/review` | Admin |
| Approved users | `GET` and `POST /api/workspace/users`, `POST /api/workspace/users/{access,invite}` | Admin |
| Task templates and holiday calendar | `GET` and `POST /api/workspace/templates`, `POST /api/workspace/templates/{status,name,schedule}`, `GET` and `POST /api/workspace/templates/holidays`, `POST /api/workspace/templates/holidays/remove` | Admin |
| Report recipients | `GET` and `POST /api/workspace/settings/email` | Admin |
| Audit Log | `GET /api/workspace/audit-events` | Admin |

Braces list alternative path segments. The workspace routes are registered in [workspace.ts](workspace.ts).

## Security and data handling

- [Permissions](lib/permissions.ts) resolve the Better Auth session from the cookie with the session cookie cache disabled. They require a verified email and check the active approval record in MySQL on every workspace request. Mutations that record an operator use the identity from that session.
- Express requires JSON for workspace writes and limits parsed JSON bodies to 64 KB. Routes and services validate values such as shift dates, statuses, task IDs, and note lengths. Queries use bound parameters for user-supplied values.
- Transactions and row locks protect task status and history updates, concurrent note edits, and approval changes. Handover and report processing use database locks. Recorded report delivery state helps prevent duplicate sends.
- Sessions expire after 15 minutes without workspace interaction. The protected activity endpoint extends an active session, and background shift polling only validates it. Existing sessions older than the idle limit may need a fresh sign-in.
- Workspace responses use `Cache-Control: no-store`. Unexpected failures are logged on the backend and return a generic error. API responses intentionally include authorized workspace data, such as task notes and report snapshots, so review response fields when adding endpoints.
- Keep database and SMTP credentials and `BETTER_AUTH_SECRET` in the Express environment. Give the Next.js service network access to Express and keep Express on a private interface where possible. Use HTTPS for the browser-facing frontend in production.

## Run

Use Node.js 22.9 or newer. Copy `.env.example` to `.env.local` and configure it for the existing MySQL schema. Use the existing Better Auth secret and set `BETTER_AUTH_URL` to the public frontend origin. For a deployment, variables can be supplied directly in the process environment.

```powershell
npm ci
npm run dev
```

Use `npm start` to run the service without watch mode and `npm run typecheck` to check its TypeScript.

Run `npm run verify:readiness` before deployment to verify connectivity, the schema required by all current migrations, and table read access using the runtime account. The check reads metadata and zero application rows. It reports missing columns or enum values in the terminal. Keep the required schema contract in `lib/database-readiness.ts` updated when adding migrations.

Use `/health` for process liveness and `/ready` for traffic readiness. The service checks readiness at startup and before API requests. Failed checks return a generic HTTP 503 with a short retry interval; details are recorded in backend logs. Checks share one in-flight probe and cache success for 10 seconds and failure for one second. The handover and report jobs verify readiness before processing.


## MySQL setup and upgrade

For a fresh MySQL 8+ database, apply [better-auth-schema.sql](better-auth-schema.sql) and the numbered migrations in [schema](schema) in order. Add the first approved administrator to `allowed_emails` using your database provisioning account. Send the first administrator a set-password link using the backend environment with SMTP configured.

```powershell
npm run invite:user -- admin@example.com
```

The command only sends to actively approved addresses that need to set a password.

For an existing installation, apply the pending migrations in order with a schema administrator or migration account before starting the updated backend and workers. Migration `002` adds shared rate limits and needs SELECT, INSERT, UPDATE, and DELETE on `auth_rate_limit`. Migration `003` adds `audit_events` and needs SELECT and INSERT on that table. New connections set their SQL session time zone to UTC. The UI displays Dhaka time.

Migration `004` adds the structured report snapshot and delivery format to `shift_report_deliveries`. The existing table-level permissions, recipients, SMTP credentials, and schedule are used as before. If the runtime role uses column-level grants, include the two new columns in its report-table grants.

Migration [`005-task-follow-up.sql`](schema/005-task-follow-up.sql) adds task owner, due time, blocker details, and the Blocked status to the task and status history tables. Apply it before restarting the backend and handover worker.

Migration [`006-task-timing.sql`](schema/006-task-timing.sql) adds the start timestamp and In progress status. Existing completion timestamps and task history are preserved.

Migration [`007-checklist-schedules.sql`](schema/007-checklist-schedules.sql) adds template schedules and the holiday calendar. Grant the runtime account SELECT, INSERT, UPDATE, and DELETE on `checklist_holidays` if it uses table-level grants. Migration [`008-report-exceptions.sql`](schema/008-report-exceptions.sql) adds report context to handovers. Apply both before starting updated API and worker processes.

Migration [`009-session-revocation.sql`](schema/009-session-revocation.sql) records the cutoff for renewed workspace access. Apply it before restarting Express. Existing approvals keep their current session cutoff until an administrator changes access.

Migration [`010-shift-task-removal.sql`](schema/010-shift-task-removal.sql) adds a removal timestamp to shift tasks. Apply it before starting the updated backend and report or handover workers.

Migration [`011-report-recovery.sql`](schema/011-report-recovery.sql) stores the next report shift and manual delivery verification time. Apply it before restarting the backend or report worker.

Migration [`012-handover-report-progress.sql`](schema/012-handover-report-progress.sql) adds notes and start time to the handover snapshot. Apply it before restarting the backend and the report and handover workers.

Migration [`013-handover-acknowledgment.sql`](schema/013-handover-acknowledgment.sql) adds the acknowledgment timestamp and officer identity to each transfer. Apply it before restarting the backend. The authorized `POST /api/workspace/handovers/acknowledge` request records receipt once per transfer, optionally assigns the task to the signed-in officer, and writes an audit event in the same transaction.

Migration [`014-timed-checklists.sql`](schema/014-timed-checklists.sql) adds per-template deadlines and recurring intervals, plus a unique check occurrence within each origin shift. It presets the matching XMM, SWIFT HK LASER, data center, SMS, and branch reminder templates. Configure timing in Task Templates. Recurring checks open at the start of each 15, 30, 60, or 120-minute interval and are due at its end (or shift end). Future checks cannot be started prematurely. Unfinished recurring checks appear as missed in ended-shift reports, and late completions appear in report exceptions. Regular tasks continue to hand over. Schedule changes take effect when a checklist is next generated for a new shift. Keep the handover job scheduled to generate each current shift, including shifts when nobody signs in.

Migration [`015-holiday-checklists.sql`](schema/015-holiday-checklists.sql) seeds the dedicated morning and evening holiday lists from the supplied workbook. Fridays and Saturdays are automatic holidays based on the Dhaka shift start date, and other holidays can be added through Task Templates. Existing regular morning and evening templates skip holidays. Holiday-only templates can use weekday and week-of-month restrictions and can have a shorter first recurring window. The separate template uniqueness constraint allows matching task names in both the regular and holiday lists. Existing night templates and previously generated tasks are preserved.

## Task ownership and blockers

- Operators and admins can assign tasks to verified users with active workspace access. An owner identifies responsibility and the existing workspace permissions govern who can edit the task.
- Due times use the Dhaka clock on input and display and are stored in UTC. A due task is flagged overdue until completed. Blocking requires a reason or an incident ticket. Unblocking returns a started task to In progress and an unstarted task to Pending.
- Status updates and follow-up edits include the task revision last seen by the operator. A stale status update returns HTTP 409 and the workspace refreshes so the operator can review the latest details before retrying. Blocked tasks move into the next shift with their owner, due time, and blocker intact. Status changes enter Task History. Follow-up changes enter the Audit Log with actor and change metadata.
- Removing a task excludes it from the current checklist, newly prepared reports for that shift, and future handovers. It preserves the task's history, prior report snapshots, and recurring template. Regenerating the current checklist keeps the task removed.
- Start task records the first start time and moves the task to In progress. Mark complete records completion after work has started. A task keeps its first start through blockers, handovers, and reopening. Reopening clears the active completion time and leaves previous completions in Task History. The UI and report files display Dhaka time.

## Report files

- Signed-in operators and admins can preview and download PDF and Excel files from Reports. The PDF opens in the browser's PDF viewer. The Excel preview shows the worksheet data in the app, and the download is an actual `.xlsx` file.
- Manual sends attach the selected format and record the authenticated sender. Automatic emails attach a PDF. A shift can still be emailed only once after it ends. Existing queued snapshots keep their original recipients and data.
- Structured reports begin with an Exceptions section listing overdue unfinished tasks, unresolved blockers, and tasks handed over at least twice by the selected shift. An ended shift uses its Dhaka end time as the overdue cutoff. New handovers preserve the owner, due time, and blocker state at transfer. Older saved reports and transfers can only show exception information supported by the data that was recorded.
- Handed-over rows use the notes and start time captured when the task transferred. For legacy transfers, the notes are blank and the first start time is shown only if it was within or before the reported shift's cutoff. Existing saved snapshots keep their original contents.
- Existing plain-text snapshots can be exported in either format with their saved text intact. New snapshots store structured task data for the worksheet. Files are generated from the saved snapshot after queueing or sending, with a 10 MB limit per file.
- The file endpoint accepts `date`, `shift`, `format` (`pdf` or `xlsx`), and optional `view=inline` for PDF. The frontend includes the snapshot `revision` when opening files or sending to prevent a changed draft from being sent without review. PDFs embed the full static Noto Sans Bengali font from release 3.011 for Bangla and Latin text. [Font release](https://github.com/notofonts/bengali/releases/tag/NotoSansBengali-v3.011) · [Font license](assets/fonts/OFL-NotoSansBengali.txt)

## Audit log

- Events include a UTC timestamp, actor, action, target, outcome, and request ID. Coverage includes successful sign-ins and known-account sign-in failures, session termination recorded by Better Auth, password changes, access approvals and invitations, restricted-route denials for signed-in operators, task changes and handovers, template changes, report queueing and delivery, email settings, and audit reads. Sign-in failures rejected before the application hooks and silent session expiry are outside that coverage.
- The admin endpoint returns up to 50 entries in descending event ID order. It accepts `category`, `outcome`, exact actor email in `actor`, `requestId`, and Dhaka calendar dates as `from` and `to` in YYYY-MM-DD format. Both dates are inclusive. Pass the returned `nextBefore` as `before` with the same filters to retrieve the next page.
- Workspace mutations and report state changes write their events in the same database transaction. Better Auth hooks and completed invitation sends use best-effort audit writes and report failures to the server log. SMTP acceptance records the sending server's response. Delivery events marked uncertain require review.
- Run [the runtime role SQL](deploy/mysql-runtime-role.sql) as a MySQL administrator. Assign the role to the application account and remove any overlapping direct or inherited grants that permit UPDATE, DELETE, or schema changes on `audit_events`. Use a separate database account for retention. After reconnecting the services, run `npm run verify:db-security` using the runtime connection settings. It checks migration 009 and the audit permissions with read-only statements and query plans.
- Audit details contain selected IDs, status values, and counts. Keep raw request payloads, passwords, tokens, task notes, email content, and report recipient lists out of events. Actor and approval email addresses are personal data. Protect the database and its backups, limit access, and set a retention schedule based on your organization's requirements.
- The application appends events and exposes no edit or delete route. For database-level enforcement, use a migration account for schema changes and restrict the runtime role to SELECT and INSERT on `audit_events`. Configure table-specific grants without broader grants that allow changes to audit records. Manage retention with a separate privileged account. Collection starts after rollout and no scheduled purge is configured.

## Auth and network configuration

- Use SMTP credentials on Express for set-password invitations, password recovery, and report email. An approval in **Users** sends a password link. An administrator can resend it for active accounts that have yet to set a password. The first administrator can use the bootstrap command above. Accounts left unverified by the old sign-up flow can request a new password link from the sign-in page once their email has an active approval. Setting the password from the link confirms ownership and revokes earlier sessions. Review accounts manually verified before this release and ask mailbox owners to reset uncertain credentials.
- Public recovery and admin invitations each have their own 15-minute cooldown per approved address and allowance of 100 sends per 24-hour window. Public recovery sends email in the background. Recovery links expire after one hour, and invitation links expire after 24 hours. Sign-in retains the per-IP limit and allows up to 10 attempts per approved address and trusted source IP per 15 minutes. These limits use the existing `auth_rate_limit` table.
- Changing workspace approval removes the account's stored sessions and password links. Renewed access requires a new sign-in or invitation. A successful set-password or reset-password request revokes the account's sessions and remaining password links in the credential transaction.
- For a public frontend, set `NODE_ENV=production` on the backend and use a shared random `AUTH_PROXY_SECRET` of at least 32 bytes on both servers. Next.js forwards the address supplied by the trusted ingress. Express accepts the forwarded address only with the shared secret. Follow the frontend README to configure the ingress header.
- Keep Express reachable only from Next.js and authorized internal services. For containers, binding to `0.0.0.0` is for private networking. Avoid publishing the Express port to the internet. Use TLS when traffic crosses an untrusted network.
- For loopback development with a local `BETTER_AUTH_URL`, the two services can run without the proxy secret. Local browser auth attempts share one rate-limit bucket. Rate limits remain enabled in development.

## Scheduled jobs

Run these from the backend project with the same database configuration as the API. Carry over your existing scheduler's timing and arguments.

```powershell
npm run jobs:handovers
npm run jobs:reports
npm run jobs:reports -- --send
```

The handover job transfers pending work from ended shifts. The report job prepares up to 12 closed shifts per run while Automatic reports is enabled. It saves each report and the position for the next run together, so a stopped worker can resume in shift order. On upgrade, it starts with the most recently closed shift. Re-enabling automatic reports starts with the shift in progress. Keep the handover job scheduled at shift boundaries. Manual sends and the delivery worker take a lock for the individual shift. The `--send` flag also attempts queued deliveries.

Admins can review an uncertain delivery on the Reports page. Verify the outcome for every original recipient before recording delivery or authorizing a retry. An authorized retry uses the saved report and recipients. The worker also preserves the attachment format of the previous attempt. Operators can still send a pending report manually while automatic reports are off.

Each report accepts up to 500 tasks and 512 KiB of input. PDF and Excel files are limited to 10 MiB, with at most two concurrent renders per backend process. If the previous shift exceeds the input budget, the report worker can still deliver other queued reports.

`npm run test:email` sends the existing dummy report to `REPORT_TEST_TO`.

Both automatic and manual checklist generation use the shift start date in Dhaka. Templates can repeat daily, on selected weekdays, on the last calendar day of the month, or on saved holiday dates. Daily, weekday, and month-end rules can skip configured holidays. Admins manage the holiday calendar in Task Templates. Schedule changes apply when generating checklists and preserve existing tasks.

## Tests

Run `npm run typecheck`. For the integration suite, create an empty disposable MySQL database whose name starts with `eod_` and contains `test`, then set `TEST_DATABASE_URL` to its connection URL and run `npm test`. The suite creates its fixtures and schema there, leaves them available for inspection, and uses a stub mail transport.
