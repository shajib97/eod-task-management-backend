import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent } from "./audit";
import type { ShiftKey } from "./current-shift";
import type { TaskStatus } from "./shift-tasks";

interface UnfinishedTask extends RowDataPacket {
    id: number;
    status: Exclude<TaskStatus, "Completed">;
    due_at: Date | null;
    owner_user_id: string | null;
    blocker_reason: string | null;
    blocker_ticket: string | null;
    notes: string | null;
    started_at: Date | null;
}

export async function handOverUnfinishedTasks(connection: PoolConnection, from: ShiftKey, to: ShiftKey) {
    if (from.date === to.date && from.name === to.name) {
        throw new Error("Choose a different destination shift.");
    }

    try {
        await connection.beginTransaction();

        const [tasks] = await connection.execute<UnfinishedTask[]>(
            `SELECT id, status, due_at, owner_user_id, blocker_reason, blocker_ticket, notes, started_at
       FROM shift_tasks
       WHERE shift_date = ? AND shift_name = ? AND status <> 'Completed' AND removed_at IS NULL AND scheduled_at IS NULL
       ORDER BY id
       FOR UPDATE`,
            [from.date, from.name],
        );

        for (const task of tasks) {
            await connection.execute(
                `INSERT INTO task_handovers (
           task_id, from_shift_date, from_shift_name,
           to_shift_date, to_shift_name,
           status_at_transfer, due_at_transfer, owner_at_transfer, blocker_reason_at_transfer, blocker_ticket_at_transfer,
           progress_recorded_at_transfer, notes_at_transfer, started_at_transfer
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
                [
                    task.id, from.date, from.name, to.date, to.name,
                    task.status, task.due_at, task.owner_user_id, task.blocker_reason, task.blocker_ticket,
                    task.notes, task.started_at,
                ],
            );

            await connection.execute(
                `UPDATE shift_tasks
         SET shift_date = ?, shift_name = ?, follow_up_revision = follow_up_revision + 1
         WHERE id = ?`,
                [to.date, to.name, task.id],
            );
        }

        if (tasks.length) {
            await appendAuditEvent(connection, {
                action: "tasks.handed_over", actor: { type: "system", service: "shift-worker" },
                target: { type: "shift", id: `${from.date} ${from.name}` },
                details: { taskCount: tasks.length, destinationDate: to.date, destinationShift: to.name },
            });
        }

        await connection.commit();
        return tasks.length;
    } catch (error) {
        await connection.rollback();
        throw error;
    }
}
