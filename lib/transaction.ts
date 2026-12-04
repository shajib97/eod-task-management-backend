import type { PoolConnection } from "mysql2/promise";
import { db } from "./db";

export async function inTransaction<T>(work: (connection: PoolConnection) => Promise<T>, existing?: PoolConnection): Promise<T> {
    const connection = existing ?? await db.getConnection();
    try {
        await connection.beginTransaction();
        const result = await work(connection);
        await connection.commit();
        return result;
    } catch (error) {
        try {
            await connection.rollback();
        } catch {
            connection.destroy();
        }
        throw error;
    } finally {
        if (!existing) connection.release();
    }
}
