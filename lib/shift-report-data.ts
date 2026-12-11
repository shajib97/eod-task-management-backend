import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { db } from "./db";
import type { ShiftKey } from "./current-shift";
import type { TaskStatus } from "./shift-tasks";

export interface ShiftReportTask extends RowDataPacket {
    id: number;
    name: string;
    notes: string | null;
    reportStatus: TaskStatus | "Handed over";
    carriedIn: number;
    startedAtDhaka: string | null;
    completedAtDhaka: string | null;
    nextShiftDate: string | null;
    nextShiftName: ShiftKey["name"] | null;
    ownerEmail: string | null;
    dueAtDhaka: string | null;
    blockerReason: string | null;
    blockerTicket: string | null;
}

export async function getShiftReportData(shift: ShiftKey, connection: Pick<PoolConnection, "execute"> = db) {
    const [tasks] = await connection.execute<ShiftReportTask[]>(
        `
        SELECT
            t.id,
            t.name,
            t.notes,
            t.status AS reportStatus,
            EXISTS (
                SELECT 1
                FROM task_handovers incoming
                WHERE incoming.task_id = t.id
                  AND incoming.to_shift_date = ?
                  AND incoming.to_shift_name = ?
            ) AS carriedIn,
            DATE_FORMAT(DATE_ADD(t.started_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
            DATE_FORMAT(
                DATE_ADD(t.completed_at, INTERVAL 6 HOUR),
                '%d-%m-%Y %h:%i:%s %p'
            ) AS completedAtDhaka,
            NULL AS nextShiftDate,
            NULL AS nextShiftName,
            owner.email AS ownerEmail,
            DATE_FORMAT(DATE_ADD(t.due_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
            t.blocker_reason AS blockerReason,
            t.blocker_ticket AS blockerTicket
        FROM shift_tasks t
        LEFT JOIN \`user\` AS owner ON owner.id = t.owner_user_id
        WHERE t.shift_date = ?
          AND t.shift_name = ?

        UNION ALL

        SELECT
            t.id,
            t.name,
            t.notes,
            'Handed over' AS reportStatus,
            EXISTS (
                SELECT 1
                FROM task_handovers incoming
                WHERE incoming.task_id = t.id
                  AND incoming.to_shift_date = ?
                  AND incoming.to_shift_name = ?
            ) AS carriedIn,
            DATE_FORMAT(DATE_ADD(t.started_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
            NULL AS completedAtDhaka,
            DATE_FORMAT(
                outgoing.to_shift_date,
                '%Y-%m-%d'
            ) AS nextShiftDate,
            outgoing.to_shift_name AS nextShiftName,
            owner.email AS ownerEmail,
            DATE_FORMAT(DATE_ADD(t.due_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
            t.blocker_reason AS blockerReason,
            t.blocker_ticket AS blockerTicket
        FROM task_handovers outgoing
        JOIN shift_tasks t ON t.id = outgoing.task_id
        LEFT JOIN \`user\` AS owner ON owner.id = t.owner_user_id
        WHERE outgoing.from_shift_date = ?
          AND outgoing.from_shift_name = ?
          AND NOT (
              t.shift_date = ?
              AND t.shift_name = ?
          )

        ORDER BY id
        `,
        [
            shift.date,
            shift.name,
            shift.date,
            shift.name,
            shift.date,
            shift.name,
            shift.date,
            shift.name,
            shift.date,
            shift.name,
        ],
    );

    return tasks;
}
