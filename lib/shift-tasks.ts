import type { RowDataPacket } from "mysql2";
import { db } from "./db";

export type TaskStatus = "Pending" | "In progress" | "Blocked" | "Completed";

interface ShiftTask extends RowDataPacket {
    id: number;
    name: string;
    notes: string | null;
    status: TaskStatus;
    carriedOver: number;
    startedAtDhaka: string | null;
    completedAtDhaka: string | null;
    ownerId: string | null;
    ownerEmail: string | null;
    dueAtDhaka: string | null;
    isOverdue: number;
    blockerReason: string | null;
    blockerTicket: string | null;
    followUpRevision: number;
}

export async function getShiftTasks(date: string, shiftName: string) {

    const [tasks] = await db.execute<ShiftTask[]>(
        `SELECT
            t.id,
            t.name,
            t.notes,
            t.status,
            t.owner_user_id AS ownerId,
            owner.email AS ownerEmail,
            DATE_FORMAT(DATE_ADD(t.due_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
            (t.status <> 'Completed' AND t.due_at IS NOT NULL AND t.due_at < UTC_TIMESTAMP()) AS isOverdue,
            t.blocker_reason AS blockerReason,
            t.blocker_ticket AS blockerTicket,
            t.follow_up_revision AS followUpRevision,
            DATE_FORMAT(DATE_ADD(t.started_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
            DATE_FORMAT(
                DATE_ADD(t.completed_at, INTERVAL 6 HOUR),
                '%d-%m-%Y %h:%i:%s %p'
            ) AS completedAtDhaka,
            EXISTS (
                SELECT 1
                FROM task_handovers AS h
                WHERE h.task_id = t.id
                  AND h.to_shift_date = t.shift_date
                  AND h.to_shift_name = t.shift_name
            ) AS carriedOver
         FROM shift_tasks AS t
         LEFT JOIN \`user\` AS owner ON owner.id = t.owner_user_id
         WHERE t.shift_date = ?
           AND t.shift_name = ?
           AND t.removed_at IS NULL
         ORDER BY
             CASE WHEN t.shift_name IN ('morning', 'evening') AND t.origin_shift_name = t.shift_name
                       AND t.origin_shift_date = t.shift_date THEN t.template_id END,
             t.id`,
        [date, shiftName]
    );

    return tasks;
}

export async function getTaskAssignees() {
    const [users] = await db.execute<(RowDataPacket & { id: string; email: string })[]>(
        `SELECT u.id, u.email
         FROM allowed_emails AS a
         JOIN \`user\` AS u ON u.email = a.email
         WHERE a.is_active = 1 AND u.emailVerified = 1
         ORDER BY u.email`,
    );
    return users;
}
