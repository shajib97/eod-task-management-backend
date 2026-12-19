import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { db } from "./db";
import { getShiftEndUtc, type ShiftKey } from "./current-shift";
import type { TaskStatus } from "./shift-tasks";
import { maxReportTasks, requireReportInputWithinBudget } from "./report-limits";

export interface ShiftReportTask extends RowDataPacket {
    id: number;
    name: string;
    notes: string | null;
    reportStatus: TaskStatus | "Handed over" | "Missed";
    carriedIn: number;
    startedAtDhaka: string | null;
    completedAtDhaka: string | null;
    nextShiftDate: string | null;
    nextShiftName: ShiftKey["name"] | null;
    ownerEmail: string | null;
    dueAtDhaka: string | null;
    blockerReason: string | null;
    blockerTicket: string | null;
    overdue: number;
    blocked: number;
    handoverCount: number;
}

export async function getShiftReportData(shift: ShiftKey, connection: Pick<PoolConnection, "execute"> = db) {
    const [tasks] = await connection.execute<ShiftReportTask[]>(
        `
        WITH requested AS (
            SELECT CAST(? AS DATE) AS shift_date, ? AS shift_name,
                   LEAST(UTC_TIMESTAMP(), CAST(? AS DATETIME)) AS cutoff,
                   CAST(? AS DATETIME) AS shift_end
        ),
        report_rows AS (
            SELECT t.id, t.name, t.notes,
                   CASE WHEN t.scheduled_at IS NOT NULL AND t.status <> 'Completed' AND s.cutoff >= s.shift_end
                        THEN 'Missed' ELSE t.status END AS reportStatus,
                   EXISTS (
                       SELECT 1 FROM task_handovers incoming
                       WHERE incoming.task_id = t.id AND incoming.to_shift_date = s.shift_date
                         AND incoming.to_shift_name = s.shift_name
                   ) AS carriedIn,
                   DATE_FORMAT(DATE_ADD(t.started_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
                   DATE_FORMAT(DATE_ADD(t.completed_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS completedAtDhaka,
                   NULL AS nextShiftDate, NULL AS nextShiftName,
                   owner.email AS ownerEmail,
                   DATE_FORMAT(DATE_ADD(t.due_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
                   t.blocker_reason AS blockerReason, t.blocker_ticket AS blockerTicket,
                   ((t.status <> 'Completed' AND COALESCE(t.due_at <= s.cutoff, FALSE))
                    OR (t.status = 'Completed' AND COALESCE(t.completed_at > t.due_at, FALSE))) AS overdue,
                   (t.status = 'Blocked') AS blocked
            FROM requested s
            JOIN shift_tasks t ON t.shift_date = s.shift_date AND t.shift_name = s.shift_name
            LEFT JOIN \`user\` AS owner ON owner.id = t.owner_user_id
            WHERE t.removed_at IS NULL

            UNION ALL

            SELECT t.id, t.name, outgoing.notes_at_transfer AS notes, 'Handed over' AS reportStatus,
                   EXISTS (
                       SELECT 1 FROM task_handovers incoming
                       WHERE incoming.task_id = t.id AND incoming.to_shift_date = s.shift_date
                         AND incoming.to_shift_name = s.shift_name
                   ) AS carriedIn,
                   DATE_FORMAT(DATE_ADD(
                       CASE
                           WHEN outgoing.progress_recorded_at_transfer = 1 THEN outgoing.started_at_transfer
                           WHEN t.started_at <= s.cutoff THEN t.started_at
                       END, INTERVAL 6 HOUR
                   ), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
                   NULL AS completedAtDhaka,
                   DATE_FORMAT(outgoing.to_shift_date, '%Y-%m-%d') AS nextShiftDate,
                   outgoing.to_shift_name AS nextShiftName, owner.email AS ownerEmail,
                   DATE_FORMAT(DATE_ADD(
                       IF(outgoing.status_at_transfer IS NULL, t.due_at, outgoing.due_at_transfer), INTERVAL 6 HOUR
                   ), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
                   IF(outgoing.status_at_transfer IS NULL, t.blocker_reason, outgoing.blocker_reason_at_transfer) AS blockerReason,
                   IF(outgoing.status_at_transfer IS NULL, t.blocker_ticket, outgoing.blocker_ticket_at_transfer) AS blockerTicket,
                   COALESCE(outgoing.due_at_transfer < s.cutoff, FALSE) AS overdue,
                   COALESCE(outgoing.status_at_transfer = 'Blocked', FALSE) AS blocked
            FROM requested s
            JOIN task_handovers outgoing ON outgoing.from_shift_date = s.shift_date
                                        AND outgoing.from_shift_name = s.shift_name
            JOIN shift_tasks t ON t.id = outgoing.task_id
            LEFT JOIN \`user\` AS owner ON owner.id = IF(
                outgoing.status_at_transfer IS NULL, t.owner_user_id, outgoing.owner_at_transfer
            )
            WHERE NOT (t.shift_date = s.shift_date AND t.shift_name = s.shift_name)
        )
        SELECT r.*, (
            SELECT COUNT(*)
            FROM task_handovers h
            WHERE h.task_id = r.id
              AND (h.from_shift_date < s.shift_date OR (
                  h.from_shift_date = s.shift_date
                  AND FIELD(h.from_shift_name, 'morning', 'evening', 'night') <= FIELD(s.shift_name, 'morning', 'evening', 'night')
              ))
        ) AS handoverCount
        FROM report_rows r CROSS JOIN requested s
        ORDER BY r.id LIMIT ?
        `,
        [shift.date, shift.name, getShiftEndUtc(shift), getShiftEndUtc(shift), maxReportTasks + 1],
    );

    requireReportInputWithinBudget(tasks);
    return tasks;
}
