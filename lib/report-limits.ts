import { RequestError } from "./request-error";

export const maxReportTasks = 500;
export const maxReportInputBytes = 512 * 1024;
const maxConcurrentRenders = 2;
let activeRenders = 0;

export function reportInputTooLarge() {
    return new RequestError(413, "This shift has too much report data to export.", "REPORT_INPUT_LIMIT");
}

export function requireReportInputWithinBudget(tasks: readonly unknown[] | null, legacyText: string | null = null) {
    if ((tasks?.length ?? 0) > maxReportTasks ||
        Buffer.byteLength(tasks === null ? legacyText ?? "" : JSON.stringify(tasks)) > maxReportInputBytes) {
        throw reportInputTooLarge();
    }
}

export async function renderWithReportLimit<T>(render: () => Promise<T>) {
    if (activeRenders >= maxConcurrentRenders) {
        throw new RequestError(503, "Report exports are busy. Try again shortly.", "REPORT_BUSY");
    }
    activeRenders++;
    try {
        return await render();
    } finally {
        activeRenders--;
    }
}
