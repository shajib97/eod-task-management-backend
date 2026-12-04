import type { RowDataPacket } from "mysql2/promise";
import { appendObservedAuditEvent } from "./audit";
import { db } from "./db";

type AuthAction = "auth.sign_in" | "auth.session_ended" | "auth.password_set" | "auth.password_reset";

interface AccountAuditRow extends RowDataPacket {
    email: string;
    role: "admin" | "operator" | null;
}

export async function auditAccountEvent(action: AuthAction, userId: string, reason?: string) {
    try {
        const [[account]] = await db.execute<AccountAuditRow[]>(
            `SELECT u.email, a.role
             FROM \`user\` u LEFT JOIN allowed_emails a ON a.email = u.email AND a.is_active = 1
             WHERE u.id = ?`, [userId],
        );

        await appendObservedAuditEvent({
            action,
            actor: account ? { type: "user", id: userId, email: account.email, role: account.role } : { type: "anonymous" },
            target: { type: "account", id: userId },
            details: reason ? { reason } : undefined,
        });
    } catch (error) {
        console.error("Audit account lookup failed", {
            action,
            code: error instanceof Error && "code" in error ? error.code : "UNKNOWN",
        });
    }
}
