import type { RowDataPacket } from "mysql2/promise";
import { appendAuditEvent } from "./audit";
import { inTransaction } from "./transaction";
import { db } from "./db";
import { withShiftReportLock } from "./shift-report-lock";
import type { ShiftKey } from "./current-shift";
import type { ShiftReportTask } from "./shift-report-data";
import { reportSubject, reportText } from "./report-snapshot";

interface EmailSettingsRow extends RowDataPacket {
    enabled: number;
    recipientEmails: string;
}

export async function queueShiftReport(
    shift: ShiftKey,
    tasks: ShiftReportTask[],
) {
    const [settings] = await db.execute<EmailSettingsRow[]>(
        `SELECT
            enabled,
            recipient_emails AS recipientEmails
         FROM email_report_settings
         WHERE id = 1`,
    );

    const config = settings[0];

    if (!config || !config.enabled) {
        return { queued: false };
    }

    const recipients = config.recipientEmails
        .split(",")
        .map((email) => email.trim())
        .filter((email) => email.length > 0);

    if (recipients.length === 0) {
        throw new Error("Email reports are enabled without recipients.");
    }

    const connection = await db.getConnection();
    try {
        const queued = await withShiftReportLock(connection, shift, () => inTransaction(async () => {
            const [existing] = await connection.execute<RowDataPacket[]>(
                "SELECT id FROM shift_report_deliveries WHERE shift_date = ? AND shift_name = ?",
                [shift.date, shift.name],
            );
            if (existing.length) return false;

            await connection.execute(
                `INSERT INTO shift_report_deliveries (
                    shift_date, shift_name, recipient_emails, report_subject, report_body, report_tasks
                 )
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [shift.date, shift.name, recipients.join(", "), reportSubject(shift), reportText(shift, tasks), JSON.stringify(tasks)],
            );
            await appendAuditEvent(connection, {
                action: "reports.queued", actor: { type: "system", service: "report-worker" },
                target: { type: "report", id: `${shift.date} ${shift.name}` },
                details: { recipientCount: recipients.length },
            });
            return true;
        }, connection));
        return { queued: queued ?? false };
    } finally {
        connection.release();
    }
}
