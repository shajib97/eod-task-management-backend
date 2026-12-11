import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { db } from "../lib/db";
import { appendAuditEvent, auditUser } from "../lib/audit";
import { inTransaction } from "../lib/transaction";
import { inviteApprovedUser } from "./invitations";

interface ApprovedUser extends RowDataPacket {
    email: string;
    role: "admin" | "operator";
    is_active: number;
}

function readEmail(formData: { get(key: string): unknown }) {
    const value = formData.get("email");

    if (typeof value !== "string") {
        throw new RequestError(400, "Enter a valid work email.");
    }

    const email = value.trim().toLowerCase();

    if (
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
        throw new RequestError(400, "Enter a valid work email.");
    }

    return email;
}

async function revokeAccountCredentials(connection: PoolConnection, email: string) {
    const [links] = await connection.execute<ResultSetHeader>(
        `DELETE v FROM verification v JOIN \`user\` u ON u.id = v.value
         WHERE u.email = ? AND v.identifier LIKE 'reset-password:%'`,
        [email],
    );
    const [sessions] = await connection.execute<ResultSetHeader>(
        `DELETE s FROM \`session\` s JOIN \`user\` u ON u.id = s.userId WHERE u.email = ?`,
        [email],
    );
    return { revokedSessions: sessions.affectedRows, revokedPasswordLinks: links.affectedRows };
}

export async function addApprovedUser(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const email = readEmail(formData);
    const role = formData.get("role");

    if (role !== "admin" && role !== "operator") {
        throw new RequestError(400, "Select a valid role.");
    }

    try {
        await inTransaction(async connection => {
            await connection.execute(
                "INSERT INTO allowed_emails (email, role, is_active, sessions_valid_after) VALUES (?, ?, 1, UTC_TIMESTAMP(3))",
                [email, role],
            );
            const revoked = await revokeAccountCredentials(connection, email);
            await appendAuditEvent(connection, {
                action: "access.approved", actor: auditUser(access), target: { type: "approval", id: email },
                details: { assignedRole: role, ...revoked },
            });
        });
    } catch (error) {
        if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ER_DUP_ENTRY"
        ) {
            throw new RequestError(
                400,
                "This email is already listed. Update its existing entry instead."
            );
        }

        throw error;
    }
    return inviteApprovedUser(email, auditUser(access));
}

export async function resendInvitation(formData: { get(key: string): unknown }, access: OperatorAccess) {
    return inviteApprovedUser(readEmail(formData), auditUser(access));
}

export async function manageApprovedUser(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const email = readEmail(formData);
    const operation = formData.get("operation");

    if (
        operation !== "activate" &&
        operation !== "deactivate" &&
        operation !== "remove"
    ) {
        throw new RequestError(400, "Invalid operation.");
    }

    if (
        operation === "remove" &&
        formData.get("confirmRemoval") !== "yes"
    ) {
        throw new RequestError(400, "Confirm that you want to remove approval.");
    }

    const actorEmail = access.user.email.trim().toLowerCase();
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        // Lock the approval rows so concurrent changes cannot
        // remove all active admins.
        const [users] = await connection.execute<ApprovedUser[]>(
            `SELECT email, role, is_active
             FROM allowed_emails
             ORDER BY email
             FOR UPDATE`
        );

        // Recheck the acting admin after acquiring the locks.
        const actor = users.find(
            (user) => user.email.toLowerCase() === actorEmail
        );

        if (
            !actor ||
            actor.role !== "admin" ||
            !actor.is_active
        ) {
            throw new RequestError(400, "Administrator access is required.");
        }

        const target = users.find(
            (user) => user.email.toLowerCase() === email
        );

        if (!target) {
            throw new RequestError(400, "This approved email no longer exists.");
        }

        if (target.email.toLowerCase() === actorEmail) {
            throw new RequestError(
                400,
                "You cannot change or remove your own access."
            );
        }

        const activeAdmins = users.filter(
            (user) => user.role === "admin" && Boolean(user.is_active)
        ).length;

        if (
            operation !== "activate" &&
            target.role === "admin" &&
            Boolean(target.is_active) &&
            activeAdmins <= 1
        ) {
            throw new RequestError(
                400,
                "At least one active administrator must remain."
            );
        }

        const wasActive = Boolean(target.is_active);
        if (operation === "remove") {
            await connection.execute(
                `DELETE FROM allowed_emails WHERE email = ?`,
                [target.email]
            );
        } else if (wasActive !== (operation === "activate")) {
            await connection.execute(
                `UPDATE allowed_emails
                 SET is_active = ?, sessions_valid_after = UTC_TIMESTAMP(3)
                 WHERE email = ?`,
                [
                    operation === "activate" ? 1 : 0,
                    target.email,
                ]
            );
        }

        if (operation === "remove" || wasActive !== (operation === "activate")) {
            const revoked = await revokeAccountCredentials(connection, target.email);
            await appendAuditEvent(connection, {
                action: operation === "remove" ? "access.removed" : operation === "activate" ? "access.activated" : "access.deactivated",
                actor: auditUser(access), target: { type: "approval", id: target.email },
                details: { assignedRole: target.role, wasActive, ...revoked },
            });
        }

        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}
