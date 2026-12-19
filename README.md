# EOD Task Management — Backend API

The Express backend provides the application logic, security boundary, database access, report generation, SMTP delivery, and scheduled processing for the [EOD Task Management frontend](https://github.com/shajib97/eod-task-management).

## Technology and architecture

| Layer | Technology |
| --- | --- |
| API | Node.js 22.9+, Express 5, TypeScript, tsx |
| Authentication | Better Auth 1.7.23, email/password authentication and MySQL-backed sessions |
| Database | MySQL 8+, mysql2 connection pool, parameterized SQL |
| Reports | PDFKit, write-excel-file |
| Email | Nodemailer over Gmail SMTP with required TLS |
| Frontend | Next.js 16, React 19, Tailwind CSS |

```text
Browser (Next.js frontend)
             |
             | Session cookie and authorized JSON requests
             v
Express API ---> Better Auth / workspace authorization
             |
             +---> MySQL (sessions, workspaces, templates, task history, audit)
             |
             +---> Report generation ---> SMTP
             |
             +---> Scheduled handover and report workers
```

The browser uses the Next.js same-origin authentication proxy. Next.js Server Components and Server Actions call the workspace API. Express derives authorization and actor identity from the verified session, owns all database and email connections, and returns the data required for each authorized workflow.

## Functionality

### Authentication and access

- Admins approve work email addresses and invite users to set a password through a one-time emailed link. Password setup establishes mailbox ownership. Public sign-up and verification-email routes are disabled.
- Both operators and admins can manage current shift tasks, handovers, task history, report previews and manual report delivery. User approvals, email configuration, task templates, holiday management, bulk import, reordering, audit reads, and uncertain delivery review require admin access.
- Sessions expire after 15 minutes of inactivity. The authenticated session activity endpoint records recent interaction across browser tabs. Background sync validates the session without renewing its idle deadline.
- Approval changes revoke previous sessions and outstanding password links. Successful password resets revoke earlier sessions and remaining password reset links.

### Shifts and checklist generation

The backend uses Asia/Dhaka time for shift boundaries and the shift start date as the shift key.

| Shift key | Name | Time in Dhaka |
| --- | --- | --- |
| `morning` | A | 08:00–15:00 |
| `evening` | B | 15:00–22:00 |
| `night` | C | 22:00–08:00 next day |

- Templates can be daily, selected weekdays, month-end, or holiday-only. They can include specific Dhaka deadlines and recurring intervals of 15, 30, 60, or 120 minutes.
- Fridays and Saturdays automatically qualify as holidays. The admin-maintained holiday calendar provides additional dates. Existing regular morning and evening templates skip holidays, and the seeded holiday lists contain 19 and 11 templates respectively. Holiday templates support weekday and week-of-month restrictions. Night templates retain their own schedule configuration.
- A recurring template creates separate occurrences, each with its own availability time, deadline, status, and timing information. A shorter first interval is supported for specified holiday checkpoints. Future occurrences cannot be started before their scheduled window. Recurring deadlines are fixed when the task is generated.
- Bulk import accepts up to 200 nonblank task names, each up to 120 characters. The preview checks duplicate and existing names using MySQL's name collation. The import rechecks under a lock and inserts new entries in the submitted order.
- Reordering is scoped to a shift and its regular or holiday checklist. The backend checks the original sequence, validates the permutation, and stores the order transactionally. Task generation copies display positions onto new task records. Existing task sequences and names are retained through template changes.
- The unique template occurrence constraint protects against duplicate checklist generation. Existing instances, including removed tasks, retain their identity when generation is retried.

### Task status, handover and history

- Tasks support Pending, In progress, Blocked, and Completed. Start records the first start time. Completion requires starting the task first and records the end time. Reopening clears the active completion timestamp while preserving the status history and first start timestamp.
- Operators can assign a verified user with active workspace access, edit progress notes, set a due time, and record blocker reasons or incident references. Blocked tasks can be unblocked to the previous work state.
- Status and follow-up changes validate the task revision under a transaction lock. Note edits check the original note so concurrent edits can be detected. Stale status requests return HTTP 409.
- Removing a task records a soft removal timestamp and appends an audit event. Removed tasks are excluded from current checklists, new reports, and future handovers. History and previously saved reports retain their evidence.
- The handover job transfers unfinished ordinary tasks from ended shifts and captures notes, start timing, owner, due time, and blockers at transfer. An operator can acknowledge each incoming transfer once, with optional ownership assignment. The acknowledgment and audit event are committed together.
- Unfinished recurring checks stay in their originating shift. Ended-shift reports show them as Missed. Completed tasks that exceed a due time appear as late in report exceptions.

### Reports and delivery

- Operators can request a report for a specific date and shift, view exceptions, and preview/download actual PDF and Excel files. PDFs embed Noto Sans Bengali for Bangla and Latin text. [Font release](https://github.com/notofonts/bengali/releases/tag/NotoSansBengali-v3.011) · [Font license](assets/fonts/OFL-NotoSansBengali.txt)
- Structured report data includes status and timing, ownership, deadline, blockers, notes, repeated handovers, missed checks, and late completions. Historical handed-over rows use stored transfer information, and saved report snapshots retain their original contents.
- The file endpoint accepts `date`, `shift`, `format` (`pdf` or `xlsx`), and optional `view=inline`. The frontend includes the snapshot `revision` when opening the file and submitting a manual email so a changed draft can be reviewed.
- A manual send attaches the selected format and records the authenticated operator. Automatic reports use PDF by default. Email can be sent after the shift has ended.
- Queued and sent reports store the snapshot and original recipients. One shift has one delivery record with a per-shift lock. Interrupted or ambiguous SMTP attempts become uncertain and require administrative review before retrying. SMTP acceptance records the sending server's result; recipient inbox delivery can require separate verification.
- The report worker catches up missed shifts in order. An administrator may record verified delivery or authorize a retry using the saved snapshot and recipients.
- Each report supports up to 500 tasks and 512 KiB of input, with a 10 MiB attachment limit and at most two concurrent renders per backend process.

## API reference

All workspace routes use the prefix `/api/workspace`. Protected endpoints require the session cookie and active approval. Braces indicate alternative path segments.

| Area | Method and path | Access |
| --- | --- | --- |
| Process and DB readiness | `GET /health`, `GET /ready` | Public health probes |
| Authentication | `/api/auth/*` | Better Auth via trusted proxy |
| Session | `GET /session`, `POST /session/activity` | Operator or admin |
| Admin session | `GET /session/admin` | Admin |
| Shift | `GET /shifts/current`, `POST /shifts/sync` | Operator or admin |
| Checklist | `GET /tasks?date=&shift=`, `GET /tasks/assignees`, `POST /tasks`, `POST /tasks/checklist` | Operator or admin |
| Task edits | `POST /tasks/{status,notes,follow-up,remove}` | Operator or admin |
| Handovers and history | `GET /handovers`, `POST /handovers/acknowledge`, `GET /task-history`, `GET /recent-activity` | Operator or admin |
| Report data and files | `GET /reports`, `GET /reports/{delivery,previous-delivery,snapshot,file}` | Operator or admin |
| Manual report send | `POST /reports/send` | Operator or admin |
| Uncertain delivery review | `POST /reports/review` | Admin |
| Approved users | `GET /users`, `POST /users`, `POST /users/{access,invite}` | Admin |
| Templates | `GET /templates`, `POST /templates`, `POST /templates/{status,name,schedule}` | Admin |
| Bulk import and order | `POST /templates/import/preview`, `POST /templates/import`, `POST /templates/reorder` | Admin |
| Additional holiday dates | `GET /templates/holidays`, `POST /templates/holidays`, `POST /templates/holidays/remove` | Admin |
| Report email settings | `GET /settings/email`, `POST /settings/email` | Admin |
| Audit events | `GET /audit-events` | Admin |

The exact contracts and access wrappers are defined in [workspace.ts](workspace.ts), [server.ts](server.ts), and the service modules. Workspace mutations use JSON bodies and share request ID and error handling.

## Security and auditability

- [Permissions](lib/permissions.ts) verifies session cookies against MySQL with the cookie cache disabled. A request also requires verified email, active approval, and a valid role. Session cutoffs reject credentials created before the latest revocation.
- Identity and audit attribution come from the authenticated backend session. Auth and workspace APIs validate request fields and return controlled errors. Express limits workspace JSON bodies to 64 KB. Queries bind user-supplied values.
- Database transactions and row locks protect task state, ownership, notes, handovers, audit writes, template order, and report state. Named locks coordinate bulk template imports, reorder operations, scheduled handovers, and report delivery.
- API responses use `Cache-Control: no-store`. Unexpected errors are logged on the backend and return a generic response. MySQL and SMTP credentials and the authentication secret stay in the backend environment.
- Sign-in requests have per-IP rate limiting and up to 10 attempts per approved email and trusted source IP per 15 minutes. Shared quota storage uses `auth_rate_limit`.
- Public recovery and admin invitations use separate rate limits, each with one send per approved address per 15 minutes and 100 sends globally per 24-hour window. Public recovery sends email in the background. Reset links expire in one hour, invitation links in 24 hours. Passwords require 12–128 characters.
- Audit records contain a UTC timestamp, category, actor, action, target, outcome, and request ID. Coverage includes sign-ins, session and password events, access approvals/revocation, task changes, acknowledgments, handovers, template changes, bulk imports, reordering, report delivery, settings changes, and audit reads. Sign-in failures rejected before application hooks and silent session expiry are outside recorded coverage.
- Workspace changes and their audit events share database transactions. Events from Better Auth hooks and completed invitation sends are recorded on a best-effort basis with errors logged. Audit details omit passwords, session tokens, raw task notes, email contents, and report recipient lists.
- The admin audit endpoint returns up to 50 records per page, accepts `category`, `outcome`, `actor`, `requestId` and inclusive Dhaka dates `from` and `to`. Use its `nextBefore` value as `before` with identical filters to load additional records.
- The runtime MySQL account should have table-scoped data privileges. Audit events are append-only through the application, and the runtime role grants only SELECT and INSERT on `audit_events`. A separate privileged account handles schema changes and authorized audit retention. Protect audit records and backups as personal and operational data.

## Environment and local startup

Prerequisites are Node.js 22.9 or newer and MySQL 8+. Configure `.env.local` from [`.env.example`](.env.example). Use the existing Better Auth secret and public frontend origin for upgraded installations.

| Variable | Purpose |
| --- | --- |
| `HOST`, `PORT` | Express listener. Defaults to `127.0.0.1:4000`. |
| `BETTER_AUTH_URL` | Browser-visible frontend origin, for example `http://localhost:3000` locally. |
| `BETTER_AUTH_SECRET` | Private persistent authentication secret. |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | MySQL connection and runtime account. Port defaults to 3306. |
| `AUTH_PROXY_SECRET` | Server-only shared auth proxy secret for production. It must match the frontend value. |
| `SMTP_USER`, `SMTP_PASSWORD` | Gmail SMTP credentials for invitations, recovery and reports. |
| `REPORT_TEST_TO` | Destination for the explicit test-email command. |

Generate a random secret when provisioning a new instance and keep the value in private deployment configuration.

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Generate separate values for authentication and trusted-proxy secrets. Preserve existing secret values during upgrades.

```powershell
npm ci
npm run verify:readiness
npm run dev
```

Use `npm start` to launch the service without watch mode. Run the Next.js frontend in a separate terminal.

## MySQL setup and upgrade

For a fresh database, create the configured schema with a MySQL administrator and apply [better-auth-schema.sql](better-auth-schema.sql) followed by all files in [schema/](schema/) in numeric order. For an existing database, apply only the pending migrations in order. Use a schema administrator or migration account for these scripts. Runtime services should use the separate application account.

| Migration | Purpose |
| --- | --- |
| [001](schema/001-workspace.sql) | Workspace tables, templates, tasks, approvals, report settings, delivery, transfers and task history |
| [002](schema/002-auth-rate-limit.sql) | Database-backed authentication and password-email rate limits |
| [003](schema/003-audit-events.sql) | Audit event storage |
| [004](schema/004-report-attachments.sql) | Structured report snapshots and attachment format |
| [005](schema/005-task-follow-up.sql) | Ownership, due times, blockers and task revision |
| [006](schema/006-task-timing.sql) | Task start time and In progress status |
| [007](schema/007-checklist-schedules.sql) | Template schedules and additional holiday dates |
| [008](schema/008-report-exceptions.sql) | Owner, due time and blocker snapshot at handover |
| [009](schema/009-session-revocation.sql) | Session-revocation cutoff |
| [010](schema/010-shift-task-removal.sql) | Soft removal of current tasks |
| [011](schema/011-report-recovery.sql) | Durable report catch-up position and manual delivery verification |
| [012](schema/012-handover-report-progress.sql) | Historical notes and start timing on transfer records |
| [013](schema/013-handover-acknowledgment.sql) | Acknowledgment time and receiving officer identity |
| [014](schema/014-timed-checklists.sql) | Fixed deadlines, recurring occurrences and selected operational timing presets |
| [015](schema/015-holiday-checklists.sql) | Dedicated morning/evening holiday lists, separate template uniqueness, holiday weekday restrictions and shorter first interval |
| [016](schema/016-template-order.sql) | Template display sequence and saved task order |

The migrations use normal MySQL DDL and data updates. In DBeaver, select the correct database and execute the SQL script with Alt+X. Migration 016 backfills the template sequence and the order of previously generated morning/evening tasks.

Apply [deploy/mysql-runtime-role.sql](deploy/mysql-runtime-role.sql) for the intended table-scoped runtime privileges. Assign the role to the application account and remove broader or overlapping grants that permit unauthorized schema or audit modifications. Reconnect the services after changing grants.

To bootstrap the first administrator, insert an active approved email through the provisioning account, then send its set-password invitation using the backend SMTP configuration. Use your own administrator email instead of the example.

```sql
INSERT INTO allowed_emails (email, role, is_active)
VALUES ('admin@example.com', 'admin', 1);
```

```powershell
npm run invite:user -- admin@example.com
```

The command sends a link only to an active approved address that still needs to set a password.

## Database readiness and deployment

```powershell
npm run verify:readiness
npm run verify:db-security
```

- `verify:readiness` checks MySQL connectivity, required schema columns, relevant enum values, occurrence and holiday uniqueness indexes, and read access using the runtime account. The command reads metadata and zero application rows. Missing or inaccessible schema elements are reported in its output.
- `verify:db-security` checks the session-revocation column and audit permissions through read-only statements and query plans.
- `GET /health` returns process liveness. `GET /ready` returns HTTP 200 when the required database schema is accessible, or HTTP 503 otherwise. API and job entry points check readiness. The HTTP probes share an in-flight check and cache successful results for 10 seconds and failed results for one second.
- A readiness failure keeps APIs unavailable for affected requests until connectivity and the required schema recover. Detailed diagnostics remain in backend logs. Keep [lib/database-readiness.ts](lib/database-readiness.ts) aligned with each new migration.

Deploy with `npm ci --omit=dev` and `npm start`. Use `NODE_ENV=production` in production. Express must be reachable from the private Next.js service and authorized internal services; use TLS when traffic crosses an untrusted network.

For production authentication, configure the same random `AUTH_PROXY_SECRET` of at least 32 bytes on both servers. The frontend validates a separate edge secret and client IP header at the trusted ingress before forwarding the address to Express. Express accepts the proxy-provided IP only with a valid shared secret. For loopback development, a loopback frontend URL and backend listener can operate without the proxy secrets. Rate limits remain enabled. See the [frontend deployment instructions](https://github.com/shajib97/eod-task-management#deployment) for the ingress configuration.

## Scheduled jobs

Run these commands with the same database and SMTP configuration as the API, from the backend project.

| Command | Behavior |
| --- | --- |
| `npm run jobs:handovers` | Catch up unfinished ordinary tasks from ended shifts and generate the current shift checklist, including recurring checks. |
| `npm run jobs:reports` | Prepare and persist eligible ended-shift reports while automatic reports are enabled. |
| `npm run jobs:reports -- --send` | Prepare reports and attempt queued delivery using each shift's saved snapshot and recipients. |
| `npm run test:email` | Send the existing dummy report to `REPORT_TEST_TO`. |

Schedule the handover worker at shift boundaries so current checklists are generated even when nobody is signed in. Schedule the report worker for closed shifts and allow periodic retries of pending work.

The report preparation worker processes up to 12 closed shifts per run. It saves each queue record and the next-shift cursor together, allowing recovery after missed runs. The initial uninitialized cursor begins with the latest closed shift. Enabling automatic reports again starts the cursor with the shift currently in progress. The delivery worker processes up to 10 Pending or interrupted Sending records per run. A manual report send can still deliver a queued report when automatic reporting is off.

Administrative reconciliation of uncertain delivery requires confirming the outcome for the original recipients. A retry uses the saved report data, recipient list, and attachment format.

## Project structure

| Path | Responsibility |
| --- | --- |
| `server.ts` | Express startup, liveness/readiness, auth proxy ingress, global middleware |
| `workspace.ts` | Workspace route registration and authorization wrappers |
| `lib/auth.ts`, `lib/permissions.ts` | Better Auth configuration, quota and access enforcement |
| `lib/db.ts`, `lib/database-readiness.ts` | MySQL pool and deployment readiness |
| `services/` | Validated workspace mutations and read operations |
| `lib/task-templates.ts`, `lib/task-handovers.ts` | Checklist generation and handover snapshots |
| `lib/shift-report-data.ts`, `lib/report-snapshot.ts`, `lib/report-file.ts` | Historical report data, immutable snapshots and document rendering |
| `lib/queue-shift-report.ts`, `lib/deliver-shift-reports.ts` | Scheduled queue and delivery recovery |
| `lib/audit.ts` | Audit event collection and actor attribution |
| `schema/` | Ordered database migrations |
| `scripts/` | Worker entry points, bootstrap, deployment verification and test-email command |
| `deploy/` | MySQL runtime role setup |
| `tests/` | Integration tests |

## Testing

```powershell
npm run typecheck
npm run verify:readiness
npm run verify:db-security
```

For integration tests, provision an empty disposable MySQL database with a name starting with `eod_` and containing `test`. Set `TEST_DATABASE_URL` to its connection URL and run the test command.

```powershell
npm test
```

The suite applies the database schema and migrations, creates its fixtures, exercises the actual Express routes, and uses a stub mail transport. It verifies invitation-only authentication, quota enforcement, session expiry and revocation, permissions, checklist schedules, recurring check timing, historical report snapshots, report file generation, delivery recovery, handover acknowledgments, bulk import and stale reorder protection, database readiness and audit logging. Use a disposable schema because the suite writes and retains test data.
