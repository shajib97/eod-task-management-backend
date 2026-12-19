import type { RowDataPacket } from "mysql2";
import { db } from "./db";

export type TaskStatus = "Pending" | "In progress" | "Blocked" | "Completed";

interface ShiftTask extends RowDataPacket {
    id: number;
    name: string;
    notes: string | null;
    status: TaskStatus;
    carriedOver: number;
    handoverId: number | null;
    acknowledgedAtDhaka: string | null;
    acknowledgedByEmail: string | null;
    startedAtDhaka: string | null;
    completedAtDhaka: string | null;
    ownerId: string | null;
    ownerEmail: string | null;
    dueAtDhaka: string | null;
    isOverdue: number;
    blockerReason: string | null;
    blockerTicket: string | null;
    followUpRevision: number;
    scheduledAtDhaka: string | null;
    isUpcoming: number;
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
            DATE_FORMAT(DATE_ADD(t.scheduled_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS scheduledAtDhaka,
            (t.scheduled_at IS NOT NULL AND t.scheduled_at > UTC_TIMESTAMP()) AS isUpcoming,
            (t.status <> 'Completed' AND t.due_at IS NOT NULL AND t.due_at <= UTC_TIMESTAMP()) AS isOverdue,
            t.blocker_reason AS blockerReason,
            t.blocker_ticket AS blockerTicket,
            t.follow_up_revision AS followUpRevision,
            DATE_FORMAT(DATE_ADD(t.started_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS startedAtDhaka,
            DATE_FORMAT(
                DATE_ADD(t.completed_at, INTERVAL 6 HOUR),
                '%d-%m-%Y %h:%i:%s %p'
            ) AS completedAtDhaka,
            (h.id IS NOT NULL) AS carriedOver,
            h.id AS handoverId,
            h.acknowledged_by_email AS acknowledgedByEmail,
            DATE_FORMAT(DATE_ADD(h.acknowledged_at, INTERVAL 6 HOUR), '%d-%m-%Y %h:%i:%s %p') AS acknowledgedAtDhaka
         FROM shift_tasks AS t
         LEFT JOIN \`user\` AS owner ON owner.id = t.owner_user_id
         LEFT JOIN task_handovers AS h ON h.id = (
             SELECT incoming.id FROM task_handovers AS incoming
             WHERE incoming.task_id = t.id
               AND incoming.to_shift_date = t.shift_date
               AND incoming.to_shift_name = t.shift_name
             ORDER BY incoming.id DESC LIMIT 1
         )
         WHERE t.shift_date = ?
           AND t.shift_name = ?
           AND t.removed_at IS NULL
         ORDER BY
             CASE WHEN t.origin_shift_name = t.shift_name AND t.origin_shift_date = t.shift_date
                  THEN COALESCE(t.template_order, CASE WHEN t.shift_name IN ('morning', 'evening') THEN t.template_id END) END,
             CASE WHEN t.template_order IS NOT NULL AND t.origin_shift_name = t.shift_name
                       AND t.origin_shift_date = t.shift_date THEN t.template_id END,
             t.occurrence_no,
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
