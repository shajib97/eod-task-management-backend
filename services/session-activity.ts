import type { RowDataPacket } from "mysql2/promise";
import { db } from "../lib/db";
import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";
import { sessionIdleSeconds } from "../lib/session-idle";

interface SessionExpiry extends RowDataPacket {
    expiresAt: Date;
}

export async function recordSessionActivity(fields: { get(key: string): unknown }, access: OperatorAccess) {
    const age = fields.get("ageMs");
    if (typeof age !== "number" || !Number.isInteger(age) || age < 0 || age >= sessionIdleSeconds * 1000) {
        throw new RequestError(400, "A recent activity age is required.");
    }

    // Take the most recent interaction across tabs, and never revive an expired session.
    const activityAt = new Date(Date.now() - age);
    await db.execute(
        `UPDATE \`session\`
         SET expiresAt = TIMESTAMPADD(SECOND, ?, GREATEST(updatedAt, ?)),
             updatedAt = GREATEST(updatedAt, ?)
         WHERE id = ? AND expiresAt > UTC_TIMESTAMP(3)
           AND TIMESTAMPADD(SECOND, ?, updatedAt) > UTC_TIMESTAMP(3)`,
        [sessionIdleSeconds, activityAt, activityAt, access.sessionId, sessionIdleSeconds],
    );
    const [[session]] = await db.execute<SessionExpiry[]>(
        `SELECT expiresAt FROM \`session\` WHERE id = ? AND expiresAt > UTC_TIMESTAMP(3)
           AND TIMESTAMPADD(SECOND, ?, updatedAt) > UTC_TIMESTAMP(3)`,
        [access.sessionId, sessionIdleSeconds],
    );
    if (!session) {
        throw new RequestError(401, "Sign in to continue.", "SIGN_IN_REQUIRED");
    }
    return { remainingMs: session.expiresAt.getTime() - Date.now() };
}
