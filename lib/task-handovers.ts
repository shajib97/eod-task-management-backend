import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent } from "./audit";

type ShiftKey = {
    date: string;
    name: "morning" | "evening" | "night";
};

interface UnfinishedTask extends RowDataPacket {
    id: number;
}

export async function handOverUnfinishedTasks(connection: PoolConnection, from: ShiftKey, to: ShiftKey) {
    if (from.date === to.date && from.name === to.name) {
        throw new Error("Choose a different destination shift.");
    }

    try {
        await connection.beginTransaction();

        const [tasks] = await connection.execute<UnfinishedTask[]>(
            `SELECT id
       FROM shift_tasks
       WHERE shift_date = ? AND shift_name = ? AND status <> 'Completed'
       ORDER BY id
       FOR UPDATE`,
            [from.date, from.name],
        );

        for (const task of tasks) {
            await connection.execute(
                `INSERT INTO task_handovers (
           task_id, from_shift_date, from_shift_name,
           to_shift_date, to_shift_name
         ) VALUES (?, ?, ?, ?, ?)`,
                [task.id, from.date, from.name, to.date, to.name],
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
