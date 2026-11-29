import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { ShiftKey } from "./current-shift";

interface LockRow extends RowDataPacket {
    acquired: number | null;
}

export function shiftReportLockName(shift: ShiftKey) {
    return `eod_task_management.report.${shift.date}.${shift.name}`;
}

export async function withShiftReportLock<T>(
    connection: PoolConnection, shift: ShiftKey, work: () => Promise<T>,
): Promise<T | undefined> {
    const key = shiftReportLockName(shift);
    const [locks] = await connection.execute<LockRow[]>("SELECT GET_LOCK(?, 0) AS acquired", [key]);
    if (locks[0]?.acquired === 0) return;
    if (locks[0]?.acquired !== 1) throw new Error("Could not acquire the shift report lock.");

    try {
        return await work();
    } finally {
        await connection.execute("SELECT RELEASE_LOCK(?)", [key]);
    }
}
