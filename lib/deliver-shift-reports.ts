import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { ShiftKey } from "./current-shift";
import { appendAuditEvent, withAuditContext } from "./audit";
import { inTransaction } from "./transaction";
import { db } from "./db";
import { sendEmail } from "./mailer";
import { withShiftReportLock } from "./shift-report-lock";

interface LockRow extends RowDataPacket {
    acquired: number | null;
}

interface SettingsRow extends RowDataPacket {
    enabled: number;
}

interface Candidate extends RowDataPacket, ShiftKey {
    id: number;
}

interface DeliveryRow extends RowDataPacket {
    delivery_status: "Pending" | "Sending" | "Sent" | "Failed" | "Uncertain";
    recipient_emails: string;
    report_subject: string;
    report_body: string;
}

async function deliverReport(connection: PoolConnection, candidate: Candidate) {
    const { id } = candidate;
    const event = {
        action: "reports.delivery",
        actor: { type: "system", service: "report-worker" },
        target: { type: "report", id: `${candidate.date} ${candidate.name}` },
    } as const;
    const [[report]] = await connection.execute<DeliveryRow[]>(
        `SELECT delivery_status, recipient_emails, report_subject, report_body
         FROM shift_report_deliveries WHERE id = ?`, [id],
    );
    if (report?.delivery_status === "Sending") {
        // The shift lock proves no live sender owns this delivery.
        await inTransaction(async () => {
            await connection.execute(
                `UPDATE shift_report_deliveries
                 SET delivery_status = 'Uncertain',
                     last_error = 'Previous sender stopped before recording its result.'
                 WHERE id = ?`, [id],
            );
            await appendAuditEvent(connection, { ...event, outcome: "uncertain", details: { mode: "scheduled", state: "Uncertain", reason: "previous_sender_interrupted" } });
        }, connection);
        return;
    }
    if (report?.delivery_status !== "Pending") return;

    const [[settings]] = await connection.execute<SettingsRow[]>(
        "SELECT enabled FROM email_report_settings WHERE id = 1",
    );
    if (!settings?.enabled) return;

    if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) {
        throw new Error("Missing SMTP credentials.");
    }

    const recipients = report.recipient_emails.split(",").map(email => email.trim()).filter(Boolean);
    await inTransaction(async () => {
        await connection.execute(
            `UPDATE shift_report_deliveries
             SET delivery_status = 'Sending', attempts = attempts + 1,
                 last_attempt_at = UTC_TIMESTAMP(), last_error = NULL
             WHERE id = ?`, [id],
        );
        await appendAuditEvent(connection, { ...event, outcome: "started", details: { mode: "scheduled", recipientCount: recipients.length } });
    }, connection);

    let result;
    try {
        result = await sendEmail({
            recipients, subject: report.report_subject, body: report.report_body,
        });
    } catch {
        await inTransaction(async () => {
            await connection.execute(
                `UPDATE shift_report_deliveries
                 SET delivery_status = 'Uncertain',
                     last_error = 'SMTP attempt failed; check delivery before retrying.'
                 WHERE id = ?`, [id],
            );
            await appendAuditEvent(connection, { ...event, outcome: "uncertain", details: { mode: "scheduled", state: "Uncertain", reason: "smtp_failure" } });
        }, connection);
        console.error(`Report ${id}: delivery uncertain; review required.`);
        return;
    }

    const fullyAccepted = result.accepted.length === recipients.length && result.rejected.length === 0;
    await inTransaction(async () => {
        await connection.execute(
            `UPDATE shift_report_deliveries
             SET delivery_status = ?, sent_at = ?, message_id = ?, last_error = ?
             WHERE id = ?`,
            [
                fullyAccepted ? "Sent" : "Uncertain",
                fullyAccepted ? new Date() : null,
                result.messageId,
                fullyAccepted ? null : "Not all recipients were accepted. Review before retrying.",
                id,
            ],
        );
        await appendAuditEvent(connection, { ...event, outcome: fullyAccepted ? "success" : "uncertain", details: { mode: "scheduled", state: fullyAccepted ? "Sent" : "Uncertain" } });
    }, connection);
    console.log(`Report ${id}: ${fullyAccepted ? "SMTP accepted" : "review required"}.`);
}

export async function deliverShiftReports() {
    const connection = await db.getConnection();
    let locked = false;
    try {
        const [[lock]] = await connection.execute<LockRow[]>(
            "SELECT GET_LOCK('eod_task_management.report_delivery', 0) AS acquired",
        );
        locked = lock?.acquired === 1;
        if (!locked) {
            console.log("Another report delivery job is running.");
            return;
        }

        const [reports] = await connection.execute<Candidate[]>(
            `SELECT id, DATE_FORMAT(shift_date, '%Y-%m-%d') AS date, shift_name AS name
             FROM shift_report_deliveries
             WHERE delivery_status IN ('Sending', 'Pending')
             ORDER BY (delivery_status = 'Sending') DESC, id
             LIMIT 10`,
        );
        for (const report of reports) {
            await withShiftReportLock(connection, report, () => withAuditContext(() => deliverReport(connection, report)));
        }
    } finally {
        try {
            if (locked) {
                await connection.execute("SELECT RELEASE_LOCK('eod_task_management.report_delivery')");
            }
        } finally {
            connection.release();
        }
    }
}
