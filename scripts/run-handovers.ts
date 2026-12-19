import type { RowDataPacket } from "mysql2";
import {
    getCurrentShiftKey,
    getNextShiftKey,
    type ShiftKey,
} from "../lib/current-shift";
import { db } from "../lib/db";
import { getDatabaseReadiness } from "../lib/database-readiness";
import { handOverUnfinishedTasks } from "../lib/task-handovers";
import { generateTasksForShift } from "../lib/task-templates";

interface SourceShift extends RowDataPacket {
    date: string;
    name: ShiftKey["name"];
}

interface LockResult extends RowDataPacket {
    acquired: number | null;
}

async function runHandovers() {
    if (!(await getDatabaseReadiness()).ready) throw new Error("Database is not ready.");
    const lockConnection = await db.getConnection();

    try {
        const [locks] = await lockConnection.execute<LockResult[]>(
            "SELECT GET_LOCK('eod_task_management.handovers', 0) AS acquired",
        );

        if (locks[0].acquired !== 1) {
            console.log("Another handover job is running.");
            return;
        }

        const current = getCurrentShiftKey();
        let totalMoved = 0;

        // Limit each run's work. Later runs continue any remaining catch-up.
        for (let step = 0; step < 100; step++) {
            const [sources] = await lockConnection.execute<SourceShift[]>(
                `SELECT
           DATE_FORMAT(shift_date, '%Y-%m-%d') AS date,
           shift_name AS name
         FROM shift_tasks
         WHERE status <> 'Completed' AND removed_at IS NULL AND scheduled_at IS NULL
           AND (
             shift_date < ?
             OR (
               shift_date = ?
               AND FIELD(shift_name, 'morning', 'evening', 'night')
                 < FIELD(?, 'morning', 'evening', 'night')
             )
           )
         GROUP BY shift_date, shift_name
         ORDER BY
           shift_date,
           FIELD(shift_name, 'morning', 'evening', 'night')
         LIMIT 1`,
                [current.date, current.date, current.name],
            );

            const source = sources[0];

            if (!source) break;

            const destination = getNextShiftKey(source);
            const moved = await handOverUnfinishedTasks(lockConnection, source, destination);

            totalMoved += moved;

            console.log(
                `${source.date} ${source.name} -> ` +
                `${destination.date} ${destination.name}: ${moved} task(s)`,
            );
        }

        await generateTasksForShift(lockConnection, current);
        console.log(`Finished. Total task transfers: ${totalMoved}`);
    } finally {
        try {
            await lockConnection.execute(
                "SELECT RELEASE_LOCK('eod_task_management.handovers')",
            );
        } finally {
            lockConnection.release();
        }
    }
}

runHandovers()
    .catch((error) => {
        console.error("Handover job failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await db.end();
    });
