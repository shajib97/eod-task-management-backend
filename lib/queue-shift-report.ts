import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, withAuditContext } from "./audit";
import { getCurrentShiftKey, getNextShiftKey, getPreviousShiftKey, getShiftEndUtc, type ShiftKey } from "./current-shift";
import { db } from "./db";
import { RequestError } from "./request-error";
import { getShiftReportData } from "./shift-report-data";
import { withShiftReportLock } from "./shift-report-lock";
import { reportSubject, reportText } from "./report-snapshot";
import { inTransaction } from "./transaction";

interface ReportSchedule extends RowDataPacket {
    enabled: number;
    recipientEmails: string;
    nextDate: string | null;
    nextShift: ShiftKey["name"] | null;
}

const maxShiftsPerRun = 12;

async function readSchedule(connection: PoolConnection, lock = false) {
    const [[schedule]] = await connection.execute<ReportSchedule[]>(
        `SELECT enabled, recipient_emails AS recipientEmails,
                DATE_FORMAT(next_report_date, '%Y-%m-%d') AS nextDate, next_report_shift AS nextShift
         FROM email_report_settings WHERE id = 1 ${lock ? "FOR UPDATE" : ""}`,
    );
    return schedule;
}

async function saveScheduledReport(connection: PoolConnection, shift: ShiftKey, schedule: ReportSchedule) {
    const [[existing]] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM shift_report_deliveries WHERE shift_date = ? AND shift_name = ?",
        [shift.date, shift.name],
    );
    if (existing) return "existing";

    const recipients = schedule.recipientEmails.split(",").map(email => email.trim()).filter(Boolean);
    if (recipients.length === 0) throw new Error("Email reports are enabled without recipients.");

    let reportTasks;
    let errorMessage = null;
    try {
        reportTasks = await getShiftReportData(shift, connection);
    } catch (error) {
        if (!(error instanceof RequestError) || error.code !== "REPORT_INPUT_LIMIT") throw error;
        errorMessage = error.message;
    }
    const state = reportTasks ? "Pending" : "Failed";
    await connection.execute(
        `INSERT INTO shift_report_deliveries (
            shift_date, shift_name, recipient_emails, report_subject, report_body, report_tasks, delivery_status, last_error
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [shift.date, shift.name, recipients.join(", "), reportSubject(shift),
            reportTasks ? reportText(shift, reportTasks) : errorMessage, reportTasks ? JSON.stringify(reportTasks) : null,
            state, errorMessage],
    );
    await appendAuditEvent(connection, {
        action: "reports.queued", actor: { type: "system", service: "report-worker" },
        outcome: reportTasks ? "success" : "failure",
        target: { type: "report", id: `${shift.date} ${shift.name}` },
        details: { recipientCount: recipients.length, state, reason: reportTasks ? null : "input_too_large" },
    });
    return reportTasks ? "queued" : "failed";
}

export async function prepareScheduledReports(current = getCurrentShiftKey()) {
    const connection = await db.getConnection();
    const firstRunShift = getPreviousShiftKey(current);
    const currentEndsAt = getShiftEndUtc(current);
    const result = { queued: 0, existing: 0, failed: 0 };

    try {
        for (let step = 0; step < maxShiftsPerRun; step++) {
            const schedule = await readSchedule(connection);
            if (!schedule?.enabled) break;
            const shift = schedule.nextDate && schedule.nextShift
                ? { date: schedule.nextDate, name: schedule.nextShift }
                : firstRunShift;
            if (getShiftEndUtc(shift) >= currentEndsAt) break;

            const status = await withShiftReportLock(connection, shift, () => withAuditContext(() =>
                inTransaction(async () => {
                    const locked = await readSchedule(connection, true);
                    if (!locked?.enabled || locked.nextDate !== schedule.nextDate || locked.nextShift !== schedule.nextShift) {
                        return "schedule_changed";
                    }
                    const status = await saveScheduledReport(connection, shift, locked);
                    const next = getNextShiftKey(shift);
                    await connection.execute(
                        "UPDATE email_report_settings SET next_report_date = ?, next_report_shift = ? WHERE id = 1",
                        [next.date, next.name],
                    );
                    return status;
                }, connection),
            ));
            if (!status) break;
            if (status !== "schedule_changed") result[status]++;
        }
        return result;
    } finally {
        connection.release();
    }
}
