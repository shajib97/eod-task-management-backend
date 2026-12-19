import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import { databaseConnectionOptions } from "./db";

// Keep this contract in sync with better-auth-schema.sql and the numbered schema migrations.
const requiredColumns: Record<string, string[]> = {
    user: ["id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt"],
    session: ["id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId"],
    account: ["id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken",
        "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope", "password", "createdAt", "updatedAt"],
    verification: ["id", "identifier", "value", "expiresAt", "createdAt", "updatedAt"],
    auth_rate_limit: ["id", "key", "count", "lastRequest"],
    allowed_emails: ["email", "role", "is_active", "created_at", "sessions_valid_after"],
    task_templates: ["id", "name", "shift_name", "is_active", "schedule_mode", "weekdays_mask", "skip_holidays", "deadline_time",
        "recurrence_minutes", "holiday_only", "holiday_week_of_month", "first_due_offset_minutes", "display_order"],
    shift_tasks: ["id", "name", "shift_date", "shift_name", "status", "created_at", "template_id",
        "origin_shift_date", "origin_shift_name", "started_at", "completed_at", "notes", "owner_user_id",
        "due_at", "blocker_reason", "blocker_ticket", "follow_up_revision", "removed_at", "occurrence_no", "scheduled_at", "template_order"],
    task_handovers: ["id", "task_id", "from_shift_date", "from_shift_name", "to_shift_date", "to_shift_name", "handed_over_at",
        "status_at_transfer", "due_at_transfer", "owner_at_transfer", "blocker_reason_at_transfer", "blocker_ticket_at_transfer",
        "progress_recorded_at_transfer", "notes_at_transfer", "started_at_transfer",
        "acknowledged_at", "acknowledged_by_user_id", "acknowledged_by_email"],
    task_status_history: ["id", "task_id", "previous_status", "new_status", "shift_date", "shift_name",
        "changed_at", "changed_by_user_id", "changed_by_name"],
    checklist_holidays: ["holiday_date", "name"],
    email_report_settings: ["id", "enabled", "recipient_emails", "updated_at", "next_report_date", "next_report_shift"],
    shift_report_deliveries: ["id", "shift_date", "shift_name", "recipient_emails", "report_subject", "report_body",
        "delivery_status", "attempts", "last_attempt_at", "sent_at", "message_id", "last_error", "created_at",
        "requested_by_user_id", "requested_by_name", "requested_at", "report_tasks", "attachment_format", "verified_at"],
    audit_events: ["id", "occurred_at", "request_id", "category", "action", "outcome", "actor_type", "actor_id",
        "actor_email", "actor_role", "actor_service", "target_type", "target_id", "details"],
};

const taskStatuses = ["Pending", "Completed", "Blocked", "In progress"];
const requiredEnums: Record<string, string[]> = {
    "shift_tasks.status": taskStatuses,
    "task_status_history.previous_status": taskStatuses,
    "task_status_history.new_status": taskStatuses,
    "task_templates.schedule_mode": ["daily", "weekdays", "month-end", "holidays"],
    "task_handovers.status_at_transfer": ["Pending", "Blocked", "In progress"],
    "shift_report_deliveries.attachment_format": ["pdf", "xlsx"],
    "shift_report_deliveries.delivery_status": ["Pending", "Sending", "Sent", "Failed", "Uncertain"],
};

type Readiness = { ready: true } | { ready: false; issues: string[] };
type SchemaColumn = RowDataPacket & { tableName: string; columnName: string; columnType: string };
const checkTimeoutMs = 5_000;

export async function checkDatabaseReadiness(): Promise<Readiness> {
    let connection: Connection | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let operation = "MySQL connection";
    const check = async (): Promise<Readiness> => {
        try {
            connection = await createConnection({ ...databaseConnectionOptions, connectTimeout: 3_000 });
            if (timedOut) return { ready: false, issues: ["Database readiness check timed out."] };

            operation = "Inspecting database schema";
            const [rows] = await connection.execute<SchemaColumn[]>(
                `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName, COLUMN_TYPE AS columnType
                 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
            );
            const columns = new Map(rows.map(row => [`${row.tableName}.${row.columnName}`, row.columnType]));
            const issues: string[] = [];
            for (const [table, names] of Object.entries(requiredColumns)) {
                const missing = names.filter(name => !columns.has(`${table}.${name}`));
                if (missing.length) issues.push(`${table}: missing or inaccessible columns ${missing.join(", ")}`);
            }
            for (const [column, members] of Object.entries(requiredEnums)) {
                const type = columns.get(column);
                if (type && (!type.startsWith("enum(") || members.some(member => !type.includes(`'${member}'`)))) {
                    issues.push(`${column}: missing required enum values`);
                }
            }
            const [indexes] = await connection.execute<(RowDataPacket & { tableName: string; columnNames: string })[]>(
                `SELECT TABLE_NAME AS tableName, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columnNames
                 FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('shift_tasks','task_templates') AND NON_UNIQUE = 0
                 GROUP BY TABLE_NAME, INDEX_NAME`,
            );
            if (!indexes.some(index => index.columnNames === "template_id,origin_shift_date,origin_shift_name,occurrence_no")
                || indexes.some(index => index.columnNames === "template_id,origin_shift_date,origin_shift_name")) {
                issues.push("shift_tasks: recurring occurrence unique index is incomplete");
            }
            if (!indexes.some(index => index.tableName === "task_templates" && index.columnNames === "name,shift_name,holiday_only")
                || indexes.some(index => index.tableName === "task_templates" && index.columnNames === "name,shift_name")) {
                issues.push("task_templates: separate regular and holiday template index is incomplete");
            }
            if (issues.length) return { ready: false, issues };

            // Check SELECT access using only static identifiers and no application rows.
            for (const [table, names] of Object.entries(requiredColumns)) {
                operation = `Reading ${table}`;
                await connection.query(`SELECT ${names.map(name => "\`" + name + "\`").join(", ")} FROM \`${table}\` LIMIT 0`);
            }
            return { ready: true };
        } catch (error) {
            const code = error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN";
            return { ready: false, issues: [`${operation} failed (${code}).`] };
        } finally {
            connection?.destroy();
        }
    };
    try {
        return await Promise.race([
            check(),
            new Promise<Readiness>(resolve => {
                timer = setTimeout(() => {
                    timedOut = true;
                    connection?.destroy();
                    resolve({ ready: false, issues: ["Database readiness check timed out."] });
                }, checkTimeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

let cached: { result: Readiness; expiresAt: number } | undefined;
let pending: Promise<Readiness> | undefined;

export function getDatabaseReadiness(): Promise<Readiness> {
    if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.result);
    if (pending) return pending;

    pending = checkDatabaseReadiness().then(result => {
        if (!result.ready && JSON.stringify(result) !== JSON.stringify(cached?.result)) {
            console.error("Database not ready:", result.issues.join(" | "));
        } else if (result.ready && cached?.result.ready !== true) {
            console.log("Database ready.");
        }
        cached = { result, expiresAt: Date.now() + (result.ready ? 10_000 : 1_000) };
        return result;
    }).finally(() => { pending = undefined; });
    return pending;
}
