import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditUser } from "../lib/audit";
import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";
import { inTransaction } from "../lib/transaction";

type Fields = { get(key: string): unknown };

interface Template extends RowDataPacket {
    name: string;
    shift_name: string;
    is_active: number;
}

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

export async function addTaskTemplate(formData: Fields, access: OperatorAccess) {
    const name = readTemplateName(formData.get("name"));
    const shift = formData.get("shift");
    if (shift !== "morning" && shift !== "evening" && shift !== "night") {
        throw new RequestError(400, "Select a valid shift.");
    }

    await inTransaction(async connection => {
        let id: number;
        try {
            const [result] = await connection.execute<ResultSetHeader>(
                "INSERT INTO task_templates (name, shift_name) VALUES (?, ?)", [name, shift],
            );
            id = result.insertId;
        } catch (error) {
            if (isDuplicate(error)) return;
            throw error;
        }
        await appendAuditEvent(connection, {
            action: "templates.created", actor: auditUser(access),
            target: { type: "template", id }, details: { shift },
        });
    });
}

export async function updateTemplateStatus(formData: Fields, access: OperatorAccess) {
    const id = readTemplateId(formData.get("id"));
    const active = formData.get("active");
    if (active !== "0" && active !== "1") throw new RequestError(400, "Invalid template status.");
    const next = active === "1";

    await inTransaction(async connection => {
        const [[template]] = await connection.execute<Template[]>(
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
        const [[template]] = await connection.execute<Template[]>(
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
