import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { db } from "./db";
import type { ShiftKey } from "./current-shift";

export interface TaskTemplate extends RowDataPacket {
    id: number;
    name: string;
    shift_name: ShiftKey["name"];
    is_active: number;
    scheduleMode: "daily" | "weekdays" | "month-end" | "holidays";
    weekdaysMask: number;
    skipHolidays: number;
}

export async function getTaskTemplates() {
    const [templates] = await db.execute<TaskTemplate[]>(
        `SELECT id, name, shift_name, is_active,
                schedule_mode AS scheduleMode, weekdays_mask AS weekdaysMask, skip_holidays AS skipHolidays
         FROM task_templates
         ORDER BY
             FIELD(shift_name, 'morning', 'evening', 'night'),
             CASE WHEN shift_name IN ('morning', 'evening') THEN id END,
             name,
             id`
    );

    return templates;
}

export async function getChecklistHolidays() {
    const [holidays] = await db.execute<(RowDataPacket & { date: string; name: string })[]>(
        `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS date, name
         FROM checklist_holidays ORDER BY holiday_date`,
    );
    return holidays;
}

export async function generateTasksForShift(connection: PoolConnection, shift: ShiftKey) {
    const day = new Date(`${shift.date}T00:00:00Z`);
    const weekdayMask = 1 << ((day.getUTCDay() + 6) % 7);
    const nextDay = new Date(day.getTime() + 86_400_000);
    const isMonthEnd = nextDay.getUTCDate() === 1;

    await connection.execute(
        `INSERT INTO shift_tasks (name, template_id, shift_date, shift_name, origin_shift_date, origin_shift_name)
         SELECT t.name, t.id, ?, ?, ?, ?
         FROM task_templates AS t
         LEFT JOIN checklist_holidays AS h ON h.holiday_date = ?
         WHERE t.shift_name = ? AND t.is_active = 1
           AND (t.skip_holidays = 0 OR h.holiday_date IS NULL)
           AND CASE t.schedule_mode
               WHEN 'daily' THEN TRUE
               WHEN 'weekdays' THEN (t.weekdays_mask & ?) <> 0
               WHEN 'month-end' THEN ?
               WHEN 'holidays' THEN h.holiday_date IS NOT NULL
           END
         ORDER BY t.id
         ON DUPLICATE KEY UPDATE id = shift_tasks.id`,
        [shift.date, shift.name, shift.date, shift.name, shift.date, shift.name, weekdayMask, isMonthEnd],
    );
}
