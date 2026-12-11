import type { RowDataPacket } from "mysql2/promise";
import { db } from "./db";
import { getPreviousShiftKey, type ShiftKey } from "./current-shift";
import type { ReportFormat } from "./report-snapshot";
import { maxReportInputBytes } from "./report-limits";

interface DeliveryStatusRow extends RowDataPacket {
    deliveryStatus: "Pending" | "Sending" | "Sent" | "Failed" | "Uncertain";
}

interface ReportDeliveryRow extends DeliveryStatusRow {
    requestedByEmail: string | null;
    requestedAtDhaka: string | null;
    sentAtDhaka: string | null;
    verifiedAtDhaka: string | null;
    attempts: number;
    lastError: string | null;
    recipientEmails: string;
    reportSubject: string;
    reportBody: string;
    attachmentFormat: ReportFormat | null;
}

export async function getPreviousShiftReportStatus(current: ShiftKey) {
    const shift = getPreviousShiftKey(current);
    const [rows] = await db.execute<DeliveryStatusRow[]>(
        `SELECT delivery_status AS deliveryStatus
         FROM shift_report_deliveries
         WHERE shift_date = ? AND shift_name = ?
         LIMIT 1`,
        [shift.date, shift.name],
    );
    return { shift, deliveryStatus: rows[0]?.deliveryStatus ?? null };
}

export async function getReportDeliveryStatus(shift: ShiftKey) {

    const [rows] = await db.execute<ReportDeliveryRow[]>(
        `SELECT
            delivery_status AS deliveryStatus,
            u.email AS requestedByEmail,
            recipient_emails AS recipientEmails,
            report_subject AS reportSubject,
            IF(OCTET_LENGTH(report_body) <= ?, report_body, '') AS reportBody,
            attachment_format AS attachmentFormat,
            d.attempts,
            d.last_error AS lastError,
            DATE_FORMAT(DATE_ADD(d.verified_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS verifiedAtDhaka,
            DATE_FORMAT(
                DATE_ADD(requested_at, INTERVAL 6 HOUR),
                '%d-%m-%Y %h:%i:%s %p'
            ) AS requestedAtDhaka,
            DATE_FORMAT(
                DATE_ADD(sent_at, INTERVAL 6 HOUR),
                '%d-%m-%Y %h:%i:%s %p'
            ) AS sentAtDhaka
         FROM shift_report_deliveries d
         LEFT JOIN \`user\` u ON u.id = d.requested_by_user_id
         WHERE shift_date = ?
           AND shift_name = ?
         LIMIT 1`,
        [maxReportInputBytes, shift.date, shift.name],
    );

    return rows[0] ?? null;
}
