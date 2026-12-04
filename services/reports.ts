import type { OperatorAccess } from "../lib/permissions";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditUser } from "../lib/audit";
import { inTransaction } from "../lib/transaction";
import { db } from "../lib/db";
import { withShiftReportLock } from "../lib/shift-report-lock";
import {
    getCurrentShiftKey,
    type ShiftKey,
} from "../lib/current-shift";
import { getShiftReportData } from "../lib/shift-report-data";
import { sendEmail } from "../lib/mailer";

interface SettingsRow extends RowDataPacket {
    recipientEmails: string;
}

interface ExistingReport extends RowDataPacket {
    id: number;
    delivery_status: string;
    recipient_emails: string;
    report_subject: string;
    report_body: string;
}

export async function sendSelectedShiftReport(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const date = formData.get("date");
    const name = formData.get("shift");

    if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (name !== "morning" &&
            name !== "evening" &&
            name !== "night")
    ) {
        return { status: "invalid" } as const;
    }

    const parsedDate = new Date(`${date}T00:00:00Z`);

    if (
        Number(date.slice(0, 4)) < 1000 ||
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== date
    ) {
        return { status: "invalid" } as const;
    }

    const shift: ShiftKey = { date, name };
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
            const [[existing]] = await connection.execute<ExistingReport[]>(
                `SELECT id, delivery_status, recipient_emails, report_subject, report_body
                 FROM shift_report_deliveries WHERE shift_date = ? AND shift_name = ?`,
                [date, name],
            );
            if (existing?.delivery_status === "Sent") return "already-sent";
            if (existing && existing.delivery_status !== "Pending") return "review";

            // Pending rows have never been sent. Preserve the saved snapshot and its recipients.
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

            const { subject, body } = existing
                ? { subject: existing.report_subject, body: existing.report_body }
                : await createManualReport(shift, access, connection);

            const actor = auditUser(access);
            const target = { type: "report", id: `${date} ${name}` } as const;
            const claimed = await inTransaction(async () => {
                if (existing) {
                    const [claimed] = await connection.execute<ResultSetHeader>(
                        `UPDATE shift_report_deliveries
                         SET delivery_status = 'Sending', attempts = attempts + 1,
                             last_attempt_at = UTC_TIMESTAMP(), last_error = NULL,
                             requested_by_user_id = ?, requested_at = UTC_TIMESTAMP()
                         WHERE id = ? AND delivery_status = 'Pending'`,
                        [access.user.id, existing.id],
                    );
                    if (claimed.affectedRows !== 1) return false;
                } else {
                    await connection.execute(
                        `INSERT INTO shift_report_deliveries (
                            shift_date, shift_name, recipient_emails, report_subject, report_body,
                            delivery_status, attempts, last_attempt_at, requested_by_user_id, requested_at
                         ) VALUES (?, ?, ?, ?, ?, 'Sending', 1, UTC_TIMESTAMP(), ?, UTC_TIMESTAMP())`,
                        [date, name, recipients.join(", "), subject, body, access.user.id],
                    );
                }
                await appendAuditEvent(connection, {
                    action: "reports.delivery", actor, target, outcome: "started",
                    details: { mode: "manual", recipientCount: recipients.length },
                });
                return true;
            }, connection);
            if (!claimed) return "review";

            try {
                const result = await sendEmail({ recipients, subject, body });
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
                        details: { mode: "manual", state: accepted ? "Sent" : "Uncertain" },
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
                        details: { mode: "manual", state: "Uncertain" },
                    });
                }, connection);
                return "review";
            }
        });
        return { shift, status: status ?? "busy" };
    } catch (error) {
        console.error("Manual shift report submission failed:", error instanceof Error ? error.message : error);
        return { shift, status: "failed" };
    } finally {
        connection.release();
    }
}

async function createManualReport(shift: ShiftKey, access: OperatorAccess, connection: PoolConnection) {
    const { date, name } = shift;
    const tasks = await getShiftReportData(shift, connection);

    const completed = tasks.filter(
        (task) => task.reportStatus === "Completed",
    ).length;

    const pending = tasks.filter(
        (task) => task.reportStatus === "Pending",
    ).length;

    const handedOver = tasks.filter(
        (task) => task.reportStatus === "Handed over",
    ).length;

    const subject =
        `EOD shift report — ${date} — ${name}`;

    const lines = [
        "EOD Task Management — Shift Report",
        "",
        `Shift start date: ${date}`,
        `Shift: ${name}`,
        "Time zone: Asia/Dhaka",
        `Submitted by: ${access.user.email}`,
        "",
        `Total tasks: ${tasks.length}`,
        `Completed: ${completed}`,
        `Pending: ${pending}`,
        `Handed over: ${handedOver}`,
        "",
        "Task details and notes reflect the time of submission.",
        "",
    ];

    if (tasks.length === 0) {
        lines.push("No tasks recorded for this shift.");
    }

    for (const task of tasks) {
        lines.push(
            `${task.name} — ${task.reportStatus}`,
        );

        if (task.completedAtDhaka) {
            lines.push(
                `Completed: ${task.completedAtDhaka} (Dhaka)`,
            );
        }

        if (task.nextShiftName) {
            lines.push(
                `Handed to: ${task.nextShiftDate} ${task.nextShiftName}`,
            );
        }

        if (task.notes) {
            lines.push(`Remarks: ${task.notes}`);
        }

        lines.push("");
    }

    return { subject, body: lines.join("\n") };
}
