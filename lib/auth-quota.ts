import { createHash, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { db } from "./db";

interface QuotaRow extends RowDataPacket {
    count: number;
    lastRequest: number | string;
}

// Namespaced keys share the existing rate-limit table across backend instances.
export async function consumeAuthQuota(scope: string, identity: string, max: number, windowMs: number) {
    const hash = createHash("sha256").update(identity).digest("hex");
    const key = `eod:${scope}:${hash}`;
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        await connection.execute(
            `INSERT INTO auth_rate_limit (id, \`key\`, count, lastRequest) VALUES (?, ?, 0, 0)
             ON DUPLICATE KEY UPDATE id = auth_rate_limit.id`,
            [randomUUID(), key],
        );
        const [[row]] = await connection.execute<QuotaRow[]>(
            "SELECT count, lastRequest FROM auth_rate_limit WHERE `key` = ? FOR UPDATE", [key],
        );
        const now = Date.now();
        const start = Number(row.lastRequest);
        const expired = now - start >= windowMs;
        const count = expired ? 0 : row.count;
        const allowed = count < max;

        if (allowed) {
            await connection.execute(
                "UPDATE auth_rate_limit SET count = ?, lastRequest = ? WHERE `key` = ?",
                [count + 1, expired ? now : start, key],
            );
        }

        await connection.commit();
        return allowed;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}
