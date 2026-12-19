import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { getCurrentShiftKey, type ShiftKey } from "../lib/current-shift";
import { db } from "../lib/db";
import { appendAuditEvent, auditUser } from "../lib/audit";
import type { TaskStatus } from "../lib/shift-tasks";
import { generateTasksForShift } from "../lib/task-templates";
import { inTransaction } from "../lib/transaction";

export async function addTask(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const value = formData.get("name");
    if (typeof value !== "string") return { status: "invalid" } as const;

    const name = value.trim();
    if (!name || name.length > 120) return { status: "invalid" } as const;

    const shift = getCurrentShiftKey();

    await inTransaction(async connection => {
        const [result] = await connection.execute<ResultSetHeader>(
            "INSERT INTO shift_tasks (name, shift_date, shift_name) VALUES (?, ?, ?)",
            [name, shift.date, shift.name],
        );
        await appendAuditEvent(connection, {
            action: "tasks.created", actor: auditUser(access),
            target: { type: "task", id: result.insertId },
            details: { shiftDate: shift.date, shift: shift.name },
        });
    });
}

type Fields = { get(key: string): unknown };

interface LockedTask extends RowDataPacket {
    status: TaskStatus;
    hasStarted: number;
    ownerId: string | null;
    dueAtDhaka: string | null;
    blockerReason: string | null;
    blockerTicket: string | null;
    revision: number;
    isUpcoming: number;
    isRecurring: number;
}

async function lockCurrentTask(connection: PoolConnection, id: number, shift: ShiftKey) {
    const [[task]] = await connection.execute<LockedTask[]>(
        `SELECT status, (started_at IS NOT NULL) AS hasStarted, owner_user_id AS ownerId,
                DATE_FORMAT(DATE_ADD(due_at, INTERVAL 6 HOUR), '%Y-%m-%dT%H:%i') AS dueAtDhaka,
                blocker_reason AS blockerReason, blocker_ticket AS blockerTicket,
                follow_up_revision AS revision,
                (scheduled_at IS NOT NULL AND scheduled_at > UTC_TIMESTAMP()) AS isUpcoming,
                (scheduled_at IS NOT NULL) AS isRecurring
         FROM shift_tasks
         WHERE id = ? AND shift_date = ? AND shift_name = ? AND removed_at IS NULL
         FOR UPDATE`,
        [id, shift.date, shift.name],
    );
    return task;
}

function taskId(value: unknown) {
    return typeof value === "string" && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value)
        : null;
}

function taskRevision(value: unknown) {
    if (typeof value !== "string" || !/^(0|[1-9]\d{0,9})$/.test(value)) return null;
    const revision = Number(value);
    return revision <= 0xffff_ffff ? revision : null;
}

export async function acknowledgeHandover(formData: Fields, access: OperatorAccess) {
    const id = taskId(formData.get("id"));
    const handoverId = taskId(formData.get("handoverId"));
    const revision = taskRevision(formData.get("revision"));
    const takeOwnership = formData.get("takeOwnership");
    if (!id || !handoverId || revision === null || (takeOwnership !== null && takeOwnership !== "on")) {
        throw new RequestError(400, "Invalid handover details.");
    }

    return inTransaction(async connection => {
        const shift = getCurrentShiftKey();
        const task = await lockCurrentTask(connection, id, shift);
        if (!task) return { success: false, message: "This task has moved or is no longer available." };

        const [[handover]] = await connection.execute<(RowDataPacket & { id: number; acknowledged: number })[]>(
            `SELECT id, (acknowledged_at IS NOT NULL) AS acknowledged
             FROM task_handovers
             WHERE task_id = ? AND to_shift_date = ? AND to_shift_name = ?
             ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [id, shift.date, shift.name],
        );
        if (!handover || handover.id !== handoverId) {
            return { success: false, message: "This handover changed. Review the latest task details." };
        }
        if (handover.acknowledged) {
            return { success: false, message: "This handover has already been acknowledged." };
        }
        if (task.revision !== revision) {
            return { success: false, message: "This task changed. Review the latest details before acknowledging." };
        }
        if (takeOwnership && task.status === "Completed") {
            return { success: false, message: "A completed task can be acknowledged without changing its owner." };
        }

        const ownerId = takeOwnership ? access.user.id : task.ownerId;
        await connection.execute(
            `UPDATE task_handovers
             SET acknowledged_at = UTC_TIMESTAMP(3), acknowledged_by_user_id = ?, acknowledged_by_email = ?
             WHERE id = ?`,
            [access.user.id, access.user.email, handoverId],
        );
        await connection.execute(
            "UPDATE shift_tasks SET owner_user_id = ?, follow_up_revision = follow_up_revision + 1 WHERE id = ?",
            [ownerId, id],
        );
        await appendAuditEvent(connection, {
            action: "tasks.handover_acknowledged", actor: auditUser(access), target: { type: "task", id },
            details: {
                handoverId, shiftDate: shift.date, shift: shift.name,
                ownerChanged: ownerId !== task.ownerId, previousOwnerId: task.ownerId, ownerId,
            },
        });
        return { success: true, message: takeOwnership ? "Handover acknowledged and task assigned to you." : "Handover acknowledged." };
    });
}

export async function removeShiftTask(formData: Fields, access: OperatorAccess) {
    const id = taskId(formData.get("id"));
    if (!id) throw new RequestError(400, "Invalid task ID.");

    return inTransaction(async connection => {
        const shift = getCurrentShiftKey();
        const task = await lockCurrentTask(connection, id, shift);
        if (!task) {
            return { success: false, message: "This task is no longer available in the current shift." };
        }
        await connection.execute("UPDATE shift_tasks SET removed_at = UTC_TIMESTAMP(3) WHERE id = ?", [id]);
        await appendAuditEvent(connection, {
            action: "tasks.removed", actor: auditUser(access), target: { type: "task", id },
            details: { shiftDate: shift.date, shift: shift.name, status: task.status },
        });
        return { success: true, message: "Task removed from this shift." };
    });
}

async function recordStatusChange(
    connection: PoolConnection, access: OperatorAccess, shift: ShiftKey, id: number, from: TaskStatus, to: TaskStatus,
    startRecorded = false,
) {
    await connection.execute(
        `INSERT INTO task_status_history (
            task_id, previous_status, new_status, shift_date, shift_name, changed_by_user_id
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        [id, from, to, shift.date, shift.name, access.user.id],
    );
    await appendAuditEvent(connection, {
        action: "tasks.status_changed", actor: auditUser(access), target: { type: "task", id },
        details: { from, to, startRecorded, shiftDate: shift.date, shift: shift.name },
    });
}

export async function updateTaskStatus(formData: Fields, access: OperatorAccess) {
    const id = taskId(formData.get("id"));
    const status = formData.get("status");
    const revision = taskRevision(formData.get("revision"));
    if (!id) throw new RequestError(400, "Invalid task ID.");
    if (status !== "Pending" && status !== "In progress" && status !== "Completed") {
        throw new RequestError(400, "Invalid task status.");
    }
    if (revision === null) {
        throw new RequestError(400, "Review the current task details before trying again.", "TASK_REVISION_REQUIRED");
    }

    await inTransaction(async connection => {
        const shift = getCurrentShiftKey();
        const task = await lockCurrentTask(connection, id, shift);
        if (!task || task.revision !== revision) {
            throw new RequestError(409, "This task changed or moved. Review the latest details before trying again.", "TASK_CHANGED");
        }
        if (task.isUpcoming) throw new RequestError(409, "This check is not available yet. Wait until its scheduled window.", "TASK_NOT_AVAILABLE");
        if (task.status === status) return;
        if (status === "Completed" && !task.hasStarted) {
            throw new RequestError(409, "Start this task before marking it complete.");
        }
        if (status === "In progress" && task.status === "Completed") {
            throw new RequestError(409, "Reopen this completed task before resuming work.");
        }

        await connection.execute(
            `UPDATE shift_tasks
             SET status = ?,
                 started_at = IF(? = 'In progress', COALESCE(started_at, UTC_TIMESTAMP()), started_at),
                 completed_at = IF(? = 'Completed', UTC_TIMESTAMP(), NULL),
                 blocker_reason = NULL, blocker_ticket = NULL, follow_up_revision = follow_up_revision + 1
             WHERE id = ?`,
            [status, status, status, id],
        );
        await recordStatusChange(connection, access, shift, id, task.status, status, status === "In progress" && !task.hasStarted);
    });
}

function parseDhakaDueTime(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || value < "1000-01-02T00:00") return null;
    const local = new Date(value + ":00Z");
    if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 16) !== value) return null;
    return new Date(local.getTime() - 6 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

export async function updateTaskFollowUp(formData: Fields, access: OperatorAccess) {
    const id = taskId(formData.get("id"));
    const revision = taskRevision(formData.get("revision"));
    const rawOwner = formData.get("ownerId");
    const dueAtDhaka = formData.get("dueAtDhaka");
    const blocked = formData.get("blocked");
    const rawReason = formData.get("blockerReason");
    const rawTicket = formData.get("blockerTicket");

    if (!id || revision === null ||
        typeof rawOwner !== "string" || rawOwner.length > 36 || typeof dueAtDhaka !== "string" ||
        (blocked !== null && blocked !== "on") || typeof rawReason !== "string" || typeof rawTicket !== "string") {
        return { success: false, message: "The task details are invalid. Refresh the page and try again." };
    }
    if (rawReason.length > 500 || rawTicket.length > 120) {
        return { success: false, message: "Use at most 500 characters for the blocker and 120 for the ticket reference." };
    }

    const dueAt = dueAtDhaka ? parseDhakaDueTime(dueAtDhaka) : null;
    if (dueAtDhaka && !dueAt) return { success: false, message: "Choose a valid due date and time in Dhaka." };
    const ownerId = rawOwner || null;
    const reason = blocked ? rawReason.trim() || null : null;
    const ticket = blocked ? rawTicket.trim() || null : null;
    if (blocked && !reason && !ticket) {
        return { success: false, message: "Enter a blocker reason or an incident ticket reference." };
    }

    return inTransaction(async connection => {
        const shift = getCurrentShiftKey();
        const task = await lockCurrentTask(connection, id, shift);
        if (!task || task.revision !== revision) {
            return { success: false, message: "This task changed or moved. Copy your changes, then reopen the editor to review the latest details." };
        }
        if (blocked && task.status === "Completed") {
            return { success: false, message: "Reopen this completed task before marking it blocked." };
        }

        const ownerChanged = ownerId !== task.ownerId;
        if (ownerId && ownerChanged) {
            const [[assignee]] = await connection.execute<RowDataPacket[]>(
                `SELECT u.id
                 FROM allowed_emails AS a
                 JOIN \`user\` AS u ON u.email = a.email
                 WHERE u.id = ? AND a.is_active = 1 AND u.emailVerified = 1
                 FOR SHARE`,
                [ownerId],
            );
            if (!assignee || assignee.id !== ownerId) {
                return { success: false, message: "Choose an officer with active workspace access." };
            }
        }

        const statusBeforeBlock = task.hasStarted ? "In progress" : "Pending";
        const status = blocked ? "Blocked" : task.status === "Blocked" ? statusBeforeBlock : task.status;
        const dueChanged = (dueAtDhaka || null) !== task.dueAtDhaka;
        if (task.isRecurring && dueChanged) {
            return { success: false, message: "Recurring checks keep their scheduled deadline." };
        }
        const blockerChanged = reason !== task.blockerReason || ticket !== task.blockerTicket;
        if (!ownerChanged && !dueChanged && !blockerChanged && status === task.status) {
            return { success: true, message: "Task details saved." };
        }

        await connection.execute(
            `UPDATE shift_tasks
             SET owner_user_id = ?, due_at = ?, status = ?, blocker_reason = ?, blocker_ticket = ?,
                 follow_up_revision = follow_up_revision + 1
             WHERE id = ?`,
            [ownerId, dueAt, status, reason, ticket, id],
        );
        if (status !== task.status) {
            await recordStatusChange(connection, access, shift, id, task.status, status);
        }
        await appendAuditEvent(connection, {
            action: "tasks.follow_up_changed", actor: auditUser(access), target: { type: "task", id },
            details: {
                ownerChanged, previousOwnerId: task.ownerId, ownerId, dueChanged,
                previousDueAtDhaka: task.dueAtDhaka, dueAtDhaka: dueAtDhaka || null,
                blockerChanged, hasBlockerReason: Boolean(reason), hasBlockerTicket: Boolean(ticket),
                shiftDate: shift.date, shift: shift.name,
            },
        });
        return { success: true, message: "Task details saved." };
    });
}

export async function generateShiftChecklist(_fields: { get(key: string): unknown }, access: OperatorAccess) {
    const shift = getCurrentShiftKey();

    await inTransaction(async connection => {
        await generateTasksForShift(connection, shift);
        await appendAuditEvent(connection, {
            action: "tasks.checklist_generated", actor: auditUser(access),
            target: { type: "shift", id: `${shift.date} ${shift.name}` },
        });
    });
}

export async function updateTaskNotes(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const id = taskId(formData.get("id"));
    const rawNotes = formData.get("notes");
    const originalNotes = formData.get("originalNotes");

    if (!id) {
        return {
            success: false,
            message: "Invalid task ID.",
        };
    }

    if (
        typeof rawNotes !== "string" ||
        typeof originalNotes !== "string" ||
        rawNotes.length > 2000 ||
        originalNotes.length > 2000
    ) {
        return {
            success: false,
            message: "Notes must contain at most 2,000 characters.",
        };
    }

    const notes = rawNotes.trim();
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const shift = getCurrentShiftKey();

        const [tasks] = await connection.execute<
            (RowDataPacket & { notes: string | null })[]
        >(
            `SELECT notes
             FROM shift_tasks
             WHERE id = ?
               AND shift_date = ?
               AND shift_name = ?
               AND removed_at IS NULL
             FOR UPDATE`,
            [id, shift.date, shift.name]
        );

        const task = tasks[0];

        if (!task) {
            await connection.rollback();

            return {
                success: false,
                message:
                    "This task is no longer in the current shift. Copy your draft and refresh the page.",
            };
        }

        if ((task.notes ?? "") !== originalNotes) {
            await connection.rollback();

            return {
                success: false,
                message:
                    "Another officer changed this note. Copy your draft, cancel editing, and review the latest note.",
            };
        }

        if ((task.notes ?? "") !== notes) {
            await connection.execute("UPDATE shift_tasks SET notes = ? WHERE id = ?", [notes || null, id]);
            await appendAuditEvent(connection, {
                action: "tasks.notes_changed", actor: auditUser(access), target: { type: "task", id },
                details: { hadNotes: Boolean(task.notes), hasNotes: Boolean(notes), shiftDate: shift.date, shift: shift.name },
            });
        }

        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }


    return {
        success: true,
        message: "Note saved.",
    };
}
