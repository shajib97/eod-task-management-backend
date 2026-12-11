import type { RowDataPacket } from "mysql2/promise";
import { db } from "./db";

interface AllowedEmail extends RowDataPacket {
    email: string;
    role: "admin" | "operator";
    is_active: number;
    sessionsValidAfter: Date | null;
}

export async function getApprovedAccess(email: string) {
    const normalizedEmail = email.trim().toLowerCase();

    const [rows] = await db.execute<AllowedEmail[]>(
        `SELECT email, role, is_active, sessions_valid_after AS sessionsValidAfter
         FROM allowed_emails
         WHERE email = ?
           AND is_active = 1
         LIMIT 1`,
        [normalizedEmail]
    );

    return rows[0] ?? null;
}

export async function hasApprovedUserId(userId: string) {
    const [[approved]] = await db.execute<RowDataPacket[]>(
        `SELECT 1
         FROM \`user\` u JOIN allowed_emails a ON a.email = u.email
         WHERE u.id = ? AND a.is_active = 1`,
        [userId],
    );
    return Boolean(approved);
}
