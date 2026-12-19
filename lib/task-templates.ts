import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { db } from "./db";
import { getShiftStartUtc, shiftDurationMinutes, shiftStartMinutes, type ShiftKey } from "./current-shift";

export interface TaskTemplate extends RowDataPacket {
    id: number;
    name: string;
    shift_name: ShiftKey["name"];
    is_active: number;
    scheduleMode: "daily" | "weekdays" | "month-end" | "holidays";
    weekdaysMask: number;
    skipHolidays: number;
    deadlineTime: string | null;
    recurrenceMinutes: number | null;
    holidayWeekOfMonth: number;
    firstDueOffsetMinutes: number | null;
    displayOrder: number;
}

export async function getTaskTemplates() {
    const [templates] = await db.execute<TaskTemplate[]>(
        `SELECT id, name, shift_name, is_active,
                schedule_mode AS scheduleMode, weekdays_mask AS weekdaysMask, skip_holidays AS skipHolidays,
                TIME_FORMAT(deadline_time, '%H:%i') AS deadlineTime, recurrence_minutes AS recurrenceMinutes,
                holiday_week_of_month AS holidayWeekOfMonth, first_due_offset_minutes AS firstDueOffsetMinutes,
                display_order AS displayOrder
         FROM task_templates
         ORDER BY
             FIELD(shift_name, 'morning', 'evening', 'night'),
             display_order,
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
    const isWeekend = day.getUTCDay() === 5 || day.getUTCDay() === 6;
    const weekOfMonth = Math.ceil(day.getUTCDate() / 7);
    const nextDay = new Date(day.getTime() + 86_400_000);
    const isMonthEnd = nextDay.getUTCDate() === 1;
    const startUtc = getShiftStartUtc(shift);
    const duration = shiftDurationMinutes[shift.name];

    await connection.execute(
        `INSERT INTO shift_tasks (name, template_id, shift_date, shift_name, origin_shift_date, origin_shift_name,
                                    occurrence_no, scheduled_at, due_at, template_order)
         WITH RECURSIVE slots (slot) AS (
             SELECT 0 UNION ALL SELECT slot + 1 FROM slots WHERE slot < 40
         )
         SELECT t.name, t.id, ?, ?, ?, ?, slots.slot,
                IF(t.recurrence_minutes IS NULL, NULL,
                   TIMESTAMPADD(MINUTE, IF(slots.slot = 0, 0, COALESCE(t.first_due_offset_minutes, t.recurrence_minutes) + (slots.slot - 1) * t.recurrence_minutes), ?)),
                CASE
                    WHEN t.recurrence_minutes IS NOT NULL THEN TIMESTAMPADD(MINUTE, LEAST(COALESCE(t.first_due_offset_minutes, t.recurrence_minutes) + slots.slot * t.recurrence_minutes, ?), ?)
                    WHEN t.deadline_time IS NOT NULL THEN TIMESTAMPADD(MINUTE, MOD(TIME_TO_SEC(t.deadline_time) / 60 - ? + 1440, 1440), ?)
                END, t.display_order
         FROM task_templates AS t
         JOIN slots ON (t.recurrence_minutes IS NULL AND slots.slot = 0)
                       OR (t.recurrence_minutes IS NOT NULL AND IF(slots.slot = 0, 0, COALESCE(t.first_due_offset_minutes, t.recurrence_minutes) + (slots.slot - 1) * t.recurrence_minutes) < ?)
         LEFT JOIN checklist_holidays AS h ON h.holiday_date = ?
         WHERE t.shift_name = ? AND t.is_active = 1
           AND (t.skip_holidays = 0 OR (h.holiday_date IS NULL AND ? = 0))
           AND CASE t.schedule_mode
               WHEN 'daily' THEN TRUE
               WHEN 'weekdays' THEN (t.weekdays_mask & ?) <> 0
               WHEN 'month-end' THEN ?
               WHEN 'holidays' THEN (h.holiday_date IS NOT NULL OR ? = 1)
                   AND (t.weekdays_mask = 0 OR (t.weekdays_mask & ?) <> 0)
                   AND (t.holiday_week_of_month = 0 OR t.holiday_week_of_month = ?)
           END
           AND NOT EXISTS (
               SELECT 1 FROM shift_tasks AS existing
               WHERE existing.template_id = t.id AND existing.origin_shift_date = ? AND existing.origin_shift_name = ?
           )
         ORDER BY t.display_order, t.id, slots.slot
         ON DUPLICATE KEY UPDATE id = shift_tasks.id`,
        [shift.date, shift.name, shift.date, shift.name, startUtc, duration, startUtc,
            shiftStartMinutes[shift.name], startUtc, duration, shift.date, shift.name, isWeekend, weekdayMask, isMonthEnd,
            isWeekend, weekdayMask, weekOfMonth, shift.date, shift.name],
    );
}
