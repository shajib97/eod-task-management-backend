import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditUser } from "../lib/audit";
import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";
import { inTransaction } from "../lib/transaction";
import type { TaskTemplate } from "../lib/task-templates";

type Fields = { get(key: string): unknown };

function readTemplateId(value: unknown) {
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new RequestError(400, "Invalid template ID.");
    }
    return Number(value);
}

function readTemplateName(value: unknown) {
    if (typeof value !== "string") throw new RequestError(400, "Enter a task name.");
    const name = value.trim();
    if (!name || name.length > 120) throw new RequestError(400, "Task name must contain 1\u2013120 characters.");
    return name;
}

function isDuplicate(error: unknown) {
    return error instanceof Error && "code" in error && error.code === "ER_DUP_ENTRY";
}

function readSchedule(fields: Fields) {
    const mode = fields.get("scheduleMode") ?? "daily";
    const mask = fields.get("weekdaysMask");
    const skip = fields.get("skipHolidays");
    if (mode !== "daily" && mode !== "weekdays" && mode !== "month-end" && mode !== "holidays") {
        throw new RequestError(400, "Select a valid checklist schedule.");
    }
    if (mode === "weekdays" && (typeof mask !== "string" || !/^[1-9]\d{0,2}$/.test(mask) || Number(mask) > 127)) {
        throw new RequestError(400, "Choose at least one weekday.");
    }
    if (skip !== null && skip !== "on") throw new RequestError(400, "Invalid holiday setting.");
    return { mode, weekdaysMask: mode === "weekdays" ? Number(mask) : 0, skipHolidays: mode !== "holidays" && skip === "on" };
}

export async function addTaskTemplate(formData: Fields, access: OperatorAccess) {
    const name = readTemplateName(formData.get("name"));
    const shift = formData.get("shift");
    if (shift !== "morning" && shift !== "evening" && shift !== "night") {
        throw new RequestError(400, "Select a valid shift.");
    }
    const schedule = readSchedule(formData);

    await inTransaction(async connection => {
        let id: number;
        try {
            const [result] = await connection.execute<ResultSetHeader>(
                `INSERT INTO task_templates (name, shift_name, schedule_mode, weekdays_mask, skip_holidays)
                 VALUES (?, ?, ?, ?, ?)`,
                [name, shift, schedule.mode, schedule.weekdaysMask, schedule.skipHolidays],
            );
            id = result.insertId;
        } catch (error) {
            if (isDuplicate(error)) return;
            throw error;
        }
        await appendAuditEvent(connection, {
            action: "templates.created", actor: auditUser(access),
            target: { type: "template", id }, details: { shift, ...schedule },
        });
    });
}

export async function updateTemplateStatus(formData: Fields, access: OperatorAccess) {
    const id = readTemplateId(formData.get("id"));
    const active = formData.get("active");
    if (active !== "0" && active !== "1") throw new RequestError(400, "Invalid template status.");
    const next = active === "1";

    await inTransaction(async connection => {
        const [[template]] = await connection.execute<TaskTemplate[]>(
            "SELECT is_active, shift_name FROM task_templates WHERE id = ? FOR UPDATE", [id],
        );
        if (!template || Boolean(template.is_active) === next) return;
        await connection.execute("UPDATE task_templates SET is_active = ? WHERE id = ?", [next, id]);
        await appendAuditEvent(connection, {
            action: "templates.status_changed", actor: auditUser(access), target: { type: "template", id },
            details: { wasActive: Boolean(template.is_active), active: next, shift: template.shift_name },
        });
    });
}

export async function renameTaskTemplate(formData: Fields, access: OperatorAccess) {
    const id = readTemplateId(formData.get("id"));
    const name = readTemplateName(formData.get("name"));

    await inTransaction(async connection => {
        const [[template]] = await connection.execute<TaskTemplate[]>(
            "SELECT name, shift_name FROM task_templates WHERE id = ? FOR UPDATE", [id],
        );
        if (!template || template.name === name) return;
        try {
            await connection.execute("UPDATE task_templates SET name = ? WHERE id = ?", [name, id]);
        } catch (error) {
            if (isDuplicate(error)) {
                throw new RequestError(400, "Another template already has this name for the same shift.");
            }
            throw error;
        }
        await appendAuditEvent(connection, {
            action: "templates.renamed", actor: auditUser(access), target: { type: "template", id },
            details: { shift: template.shift_name },
        });
    });
}

export async function updateTemplateSchedule(formData: Fields, access: OperatorAccess) {
    const id = readTemplateId(formData.get("id"));
    const schedule = readSchedule(formData);
    await inTransaction(async connection => {
        const [[template]] = await connection.execute<TaskTemplate[]>(
            `SELECT shift_name, schedule_mode AS scheduleMode, weekdays_mask AS weekdaysMask, skip_holidays AS skipHolidays
             FROM task_templates WHERE id = ? FOR UPDATE`,
            [id],
        );
        if (!template) throw new RequestError(404, "Task template not found.");
        if (template.scheduleMode === schedule.mode && template.weekdaysMask === schedule.weekdaysMask
            && Boolean(template.skipHolidays) === schedule.skipHolidays) return;

        await connection.execute(
            "UPDATE task_templates SET schedule_mode = ?, weekdays_mask = ?, skip_holidays = ? WHERE id = ?",
            [schedule.mode, schedule.weekdaysMask, schedule.skipHolidays, id],
        );
        await appendAuditEvent(connection, {
            action: "templates.schedule_changed", actor: auditUser(access), target: { type: "template", id },
            details: { shift: template.shift_name, previousMode: template.scheduleMode, ...schedule },
        });
    });
}

function readHolidayDate(value: unknown) {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= "1000-01-01") {
        const date = new Date(`${value}T00:00:00Z`);
        if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
    }
    throw new RequestError(400, "Choose a valid holiday date.");
}

export async function saveChecklistHoliday(formData: Fields, access: OperatorAccess) {
    const date = readHolidayDate(formData.get("date"));
    const rawName = formData.get("name");
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name || name.length > 120) throw new RequestError(400, "Enter a holiday name of at most 120 characters.");

    await inTransaction(async connection => {
        const [[holiday]] = await connection.execute<(RowDataPacket & { name: string })[]>(
            "SELECT name FROM checklist_holidays WHERE holiday_date = ? FOR UPDATE", [date],
        );
        if (holiday?.name === name) return;
        await connection.execute(
            "INSERT INTO checklist_holidays (holiday_date, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = ?",
            [date, name, name],
        );
        await appendAuditEvent(connection, {
            action: "templates.holiday_saved", actor: auditUser(access), target: { type: "holiday", id: date },
        });
    });
}

export async function removeChecklistHoliday(formData: Fields, access: OperatorAccess) {
    const date = readHolidayDate(formData.get("date"));
    await inTransaction(async connection => {
        const [result] = await connection.execute<ResultSetHeader>("DELETE FROM checklist_holidays WHERE holiday_date = ?", [date]);
        if (result.affectedRows === 0) return;
        await appendAuditEvent(connection, {
            action: "templates.holiday_removed", actor: auditUser(access), target: { type: "holiday", id: date },
        });
    });
}
