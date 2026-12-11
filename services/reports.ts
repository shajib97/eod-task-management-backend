import type { OperatorAccess } from "../lib/permissions";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditUser } from "../lib/audit";
import { inTransaction } from "../lib/transaction";
import { db } from "../lib/db";
import { withShiftReportLock } from "../lib/shift-report-lock";
import {
    getCurrentShiftKey,
    type ShiftKey,
} from "../lib/current-shift";
import { sendEmail } from "../lib/mailer";
import { createReportFile } from "../lib/report-file";
import { buildReportSnapshot, defaultReportFormat, getSavedReport, isReportFormat, reportEmailBody, reportText } from "../lib/report-snapshot";
import { RequestError } from "../lib/request-error";

interface SettingsRow extends RowDataPacket {
    recipientEmails: string;
}

type Fields = { get(key: string): unknown };

function readShift(formData: Fields): ShiftKey | null {
    const date = formData.get("date");
    const name = formData.get("shift");

    if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (name !== "morning" &&
            name !== "evening" &&
            name !== "night")
    ) {
        return null;
    }

    const parsedDate = new Date(`${date}T00:00:00Z`);

    if (
        Number(date.slice(0, 4)) < 1000 ||
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== date
    ) {
        return null;
    }

    return { date, name };
}

export async function sendSelectedShiftReport(formData: Fields, access: OperatorAccess) {
    const shift = readShift(formData);
    if (!shift) return { status: "invalid" } as const;
    const { date, name } = shift;
    const format = formData.get("format") ?? defaultReportFormat;
    const revision = formData.get("revision");
    if (!isReportFormat(format)) return { shift, status: "invalid-format" };
    if (revision !== null && revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) {
        return { shift, status: "changed" };
    }
    const current = getCurrentShiftKey();
    const order = { morning: 0, evening: 1, night: 2 };

    const hasEnded =
        date < current.date ||
        (date === current.date &&
            order[name] < order[current.name]);

    if (!hasEnded) {
        return { shift, status: "not-ended" };
    }

    const connection = await db.getConnection();
    try {
        const status = await withShiftReportLock(connection, shift, async () => {
            const existing = await getSavedReport(shift, connection);
            if (existing?.delivery_status === "Sent") return "already-sent";
            if (existing && existing.delivery_status !== "Pending") return "review";

            // Pending rows are queued for an initial attempt or an admin-approved retry.
            let recipientEmails = existing?.recipient_emails;
            if (recipientEmails === undefined) {
                const [[settings]] = await connection.execute<SettingsRow[]>(
                    "SELECT recipient_emails AS recipientEmails FROM email_report_settings WHERE id = 1",
                );
                recipientEmails = settings?.recipientEmails ?? "";
            }
            const recipients = [...new Set(recipientEmails.split(",").map(email => email.trim()).filter(Boolean))];
            if (
                recipients.length === 0 || recipients.length > 10 ||
                recipients.some(email => email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))
            ) return "recipients";
            if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) return "smtp";

            const report = await buildReportSnapshot(shift, existing, connection);
            if (revision && revision !== report.revision) return "changed";
            const attachment = await createReportFile(report, format);

            const actor = auditUser(access);
            const target = { type: "report", id: `${date} ${name}` } as const;
            const claimed = await inTransaction(async () => {
                if (existing) {
                    const [claimed] = await connection.execute<ResultSetHeader>(
                        `UPDATE shift_report_deliveries
                         SET delivery_status = 'Sending', attempts = attempts + 1,
                             last_attempt_at = UTC_TIMESTAMP(), last_error = NULL,
                             requested_by_user_id = ?, requested_at = UTC_TIMESTAMP(), attachment_format = ?
                         WHERE id = ? AND delivery_status = 'Pending'`,
                        [access.user.id, format, existing.id],
                    );
                    if (claimed.affectedRows !== 1) return false;
                } else {
                    await connection.execute(
                        `INSERT INTO shift_report_deliveries (
                            shift_date, shift_name, recipient_emails, report_subject, report_body, report_tasks, attachment_format,
                            delivery_status, attempts, last_attempt_at, requested_by_user_id, requested_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Sending', 1, UTC_TIMESTAMP(), ?, UTC_TIMESTAMP())`,
                        [
                            date, name, recipients.join(", "), report.subject,
                            reportText(shift, report.tasks ?? [], access.user.email),
                            JSON.stringify(report.tasks), format, access.user.id,
                        ],
                    );
                }
                await appendAuditEvent(connection, {
                    action: "reports.delivery", actor, target, outcome: "started",
                    details: { mode: "manual", format, recipientCount: recipients.length },
                });
                return true;
            }, connection);
            if (!claimed) return "review";

            try {
                const result = await sendEmail({
                    recipients, subject: report.subject, body: reportEmailBody(shift, format, access.user.email),
                    attachments: [attachment],
                });
                const accepted = result.accepted.length === recipients.length && result.rejected.length === 0;
                await inTransaction(async () => {
                    await connection.execute(
                        `UPDATE shift_report_deliveries
                         SET delivery_status = ?, sent_at = ?, message_id = ?, last_error = ?
                         WHERE shift_date = ? AND shift_name = ?`,
                        [
                            accepted ? "Sent" : "Uncertain",
                            accepted ? new Date() : null,
                            result.messageId,
                            accepted ? null : "Not all recipients were accepted; review before retrying.",
                            date, name,
                        ],
                    );
                    await appendAuditEvent(connection, {
                        action: "reports.delivery", actor, target, outcome: accepted ? "success" : "uncertain",
                        details: { mode: "manual", format, state: accepted ? "Sent" : "Uncertain" },
                    });
                }, connection);
                return accepted ? "sent" : "review";
            } catch (error) {
                console.error("Manual SMTP delivery could not be confirmed:", error instanceof Error ? error.message : error);
                await inTransaction(async () => {
                    await connection.execute(
                        `UPDATE shift_report_deliveries
                         SET delivery_status = 'Uncertain',
                             last_error = 'Delivery could not be confirmed; review before retrying.'
                         WHERE shift_date = ? AND shift_name = ?`,
                        [date, name],
                    );
                    await appendAuditEvent(connection, {
                        action: "reports.delivery", actor, target, outcome: "uncertain",
                        details: { mode: "manual", format, state: "Uncertain" },
                    });
                }, connection);
                return "review";
            }
        });
        return { shift, status: status ?? "busy" };
    } catch (error) {
        if (error instanceof RequestError && error.code === "REPORT_BUSY") return { shift, status: "busy" };
        if (error instanceof RequestError && error.status === 413) return { shift, status: "too-large" };
        console.error("Manual shift report submission failed:", error instanceof Error ? error.message : error);
        return { shift, status: "failed" };
    } finally {
        connection.release();
    }
}

export async function reviewShiftReport(formData: Fields, access: OperatorAccess) {
    const shift = readShift(formData);
    if (!shift) return { status: "invalid" } as const;
    const decision = formData.get("decision");
    const attempts = formData.get("attempts");
    if ((decision !== "delivered" && decision !== "retry") ||
        formData.get("confirmed") !== "yes" ||
        typeof attempts !== "string" || !/^\d{1,10}$/.test(attempts)) {
        return { shift, status: "review-confirm" } as const;
    }

    const connection = await db.getConnection();
    try {
        const status = await withShiftReportLock(connection, shift, () => inTransaction(async () => {
            const [[delivery]] = await connection.execute<(RowDataPacket & { id: number; delivery_status: string; attempts: number })[]>(
                `SELECT id, delivery_status, attempts FROM shift_report_deliveries
                 WHERE shift_date = ? AND shift_name = ? FOR UPDATE`,
                [shift.date, shift.name],
            );
            if (delivery?.delivery_status !== "Uncertain" || delivery.attempts !== Number(attempts)) {
                return "review-stale";
            }

            const delivered = decision === "delivered";
            await connection.execute(
                `UPDATE shift_report_deliveries
                 SET delivery_status = ?, verified_at = IF(?, UTC_TIMESTAMP(), NULL), last_error = NULL
                 WHERE id = ?`,
                [delivered ? "Sent" : "Pending", delivered, delivery.id],
            );
            await appendAuditEvent(connection, {
                action: "reports.reviewed", actor: auditUser(access),
                target: { type: "report", id: `${shift.date} ${shift.name}` },
                details: { decision, attempts: delivery.attempts },
            });
            return delivered ? "reviewed-delivered" : "reviewed-queued";
        }, connection));
        return { shift, status: status ?? "busy" };
    } finally {
        connection.release();
    }
}
