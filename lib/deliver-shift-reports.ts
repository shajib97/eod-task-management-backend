import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { ShiftKey } from "./current-shift";
import { appendAuditEvent, withAuditContext } from "./audit";
import { inTransaction } from "./transaction";
import { db } from "./db";
import { sendEmail } from "./mailer";
import { withShiftReportLock } from "./shift-report-lock";
import { createReportFile } from "./report-file";
import { buildReportSnapshot, defaultReportFormat, getSavedReport, reportEmailBody } from "./report-snapshot";
import { RequestError } from "./request-error";

interface LockRow extends RowDataPacket {
    acquired: number | null;
}

interface SettingsRow extends RowDataPacket {
    enabled: number;
}

async function deliverReport(connection: PoolConnection, shift: ShiftKey) {
    const report = await getSavedReport(shift, connection);
    if (!report) return;
    const { id } = report;
    const event = {
        action: "reports.delivery",
        actor: { type: "system", service: "report-worker" },
        target: { type: "report", id: `${shift.date} ${shift.name}` },
    } as const;
    if (report.delivery_status === "Sending") {
        // The shift lock proves no live sender owns this delivery.
        await inTransaction(async () => {
            await connection.execute(
                `UPDATE shift_report_deliveries
                 SET delivery_status = 'Uncertain',
                     last_error = 'Previous sender stopped before recording its result.'
                 WHERE id = ?`, [id],
            );
            await appendAuditEvent(connection, { ...event, outcome: "uncertain", details: { mode: "scheduled", format: report.attachment_format, state: "Uncertain", reason: "previous_sender_interrupted" } });
        }, connection);
        return;
    }
    if (report.delivery_status !== "Pending") return;

    const [[settings]] = await connection.execute<SettingsRow[]>(
        "SELECT enabled FROM email_report_settings WHERE id = 1",
    );
    if (!settings?.enabled) return;

    if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) {
        throw new Error("Missing SMTP credentials.");
    }

    const recipients = report.recipient_emails.split(",").map(email => email.trim()).filter(Boolean);
    const format = report.attachment_format ?? defaultReportFormat;
    let attachment;
    try {
        const snapshot = await buildReportSnapshot(shift, report, connection);
        attachment = await createReportFile(snapshot, format);
    } catch (error) {
        if (error instanceof RequestError && error.code === "REPORT_BUSY") return;
        if (!(error instanceof RequestError) || error.status !== 413) throw error;
        await inTransaction(async () => {
            await connection.execute(
                "UPDATE shift_report_deliveries SET delivery_status = 'Failed', last_error = ? WHERE id = ?",
                [error.message, id],
            );
            await appendAuditEvent(connection, {
                ...event, outcome: "failure", details: { mode: "scheduled", format, reason: "file_too_large" },
            });
        }, connection);
        console.error(`Report ${id}: report exceeds the export limit.`);
        return;
    }
    await inTransaction(async () => {
        await connection.execute(
            `UPDATE shift_report_deliveries
             SET delivery_status = 'Sending', attempts = attempts + 1,
                 last_attempt_at = UTC_TIMESTAMP(), last_error = NULL, attachment_format = ?
             WHERE id = ?`, [format, id],
        );
        await appendAuditEvent(connection, { ...event, outcome: "started", details: { mode: "scheduled", format, recipientCount: recipients.length } });
    }, connection);

    let result;
    try {
        result = await sendEmail({
            recipients, subject: report.report_subject, body: reportEmailBody(shift, format),
            attachments: [attachment],
        });
    } catch {
        await inTransaction(async () => {
            await connection.execute(
                `UPDATE shift_report_deliveries
                 SET delivery_status = 'Uncertain',
                     last_error = 'SMTP attempt failed; check delivery before retrying.'
                 WHERE id = ?`, [id],
            );
            await appendAuditEvent(connection, { ...event, outcome: "uncertain", details: { mode: "scheduled", format, state: "Uncertain", reason: "smtp_failure" } });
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
        await appendAuditEvent(connection, { ...event, outcome: fullyAccepted ? "success" : "uncertain", details: { mode: "scheduled", format, state: fullyAccepted ? "Sent" : "Uncertain" } });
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

        const [reports] = await connection.execute<(RowDataPacket & ShiftKey)[]>(
            `SELECT DATE_FORMAT(shift_date, '%Y-%m-%d') AS date, shift_name AS name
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
