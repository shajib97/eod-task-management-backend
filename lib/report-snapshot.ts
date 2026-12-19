import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { ShiftKey } from "./current-shift";
import { db } from "./db";
import { getShiftReportData, type ShiftReportTask } from "./shift-report-data";
import { maxReportInputBytes, reportInputTooLarge, requireReportInputWithinBudget } from "./report-limits";

export const defaultReportFormat = "pdf" as const;
export type ReportFormat = "pdf" | "xlsx";

export function isReportFormat(value: unknown): value is ReportFormat {
    return value === "pdf" || value === "xlsx";
}

export interface ReportTask {
    id: number;
    name: string;
    notes: string | null;
    reportStatus: ShiftReportTask["reportStatus"];
    carriedIn: number;
    startedAtDhaka?: string | null;
    completedAtDhaka: string | null;
    nextShiftDate: string | null;
    nextShiftName: ShiftKey["name"] | null;
    ownerEmail?: string | null;
    dueAtDhaka?: string | null;
    blockerReason?: string | null;
    blockerTicket?: string | null;
    overdue?: number | boolean;
    blocked?: number | boolean;
    handoverCount?: number;
}

interface SavedReport extends RowDataPacket {
    id: number;
    delivery_status: "Pending" | "Sending" | "Sent" | "Failed" | "Uncertain";
    recipient_emails: string;
    report_subject: string;
    report_body: string | null;
    report_tasks: ReportTask[] | null;
    exceeds_storage_budget: number;
    attachment_format: ReportFormat | null;
}

type ReportConnection = Pick<PoolConnection, "execute">;

export async function getSavedReport(shift: ShiftKey, connection: ReportConnection = db) {
    const [[report]] = await connection.execute<SavedReport[]>(
        `SELECT id, delivery_status, recipient_emails, report_subject, attachment_format,
                CASE WHEN report_tasks IS NULL AND OCTET_LENGTH(report_body) <= ? THEN report_body END AS report_body,
                CASE WHEN JSON_STORAGE_SIZE(report_tasks) <= ? THEN report_tasks END AS report_tasks,
                IF(report_tasks IS NULL, OCTET_LENGTH(report_body) > ?, JSON_STORAGE_SIZE(report_tasks) > ?) AS exceeds_storage_budget
         FROM shift_report_deliveries WHERE shift_date = ? AND shift_name = ?`,
        [maxReportInputBytes, 2 * maxReportInputBytes, maxReportInputBytes, 2 * maxReportInputBytes, shift.date, shift.name],
    );
    return report;
}

export function reportSummary(tasks: ReportTask[]) {
    return {
        total: tasks.length,
        completed: tasks.filter(task => task.reportStatus === "Completed").length,
        pending: tasks.filter(task => task.reportStatus === "Pending").length,
        inProgress: tasks.filter(task => task.reportStatus === "In progress").length,
        blocked: tasks.filter(task => task.reportStatus === "Blocked").length,
        handedOver: tasks.filter(task => task.reportStatus === "Handed over").length,
        missed: tasks.filter(task => task.reportStatus === "Missed").length,
    };
}

export function reportDestination(task: ReportTask) {
    return task.nextShiftDate && task.nextShiftName ? `${task.nextShiftDate} ${task.nextShiftName}` : "";
}

function reportExceptions(tasks: ReportTask[]) {
    return tasks.flatMap(task => {
        const reasons: string[] = [];
        if (task.reportStatus === "Missed") reasons.push("Missed check");
        else if (task.overdue) reasons.push(task.reportStatus === "Completed" ? "Completed late" : "Overdue");
        if (task.blocked || task.reportStatus === "Blocked") reasons.push("Blocked");
        if ((task.handoverCount ?? 0) >= 2) reasons.push(`Carried over ${task.handoverCount} times`);
        if (reasons.length === 0) return [];
        return [{
            id: task.id, name: task.name, status: task.reportStatus, reasons,
            overdue: Boolean(task.overdue),
            ownerEmail: task.ownerEmail ?? null, dueAtDhaka: task.dueAtDhaka ?? null,
            blockerReason: task.blockerReason ?? null, blockerTicket: task.blockerTicket ?? null,
        }];
    });
}

export async function buildReportSnapshot(shift: ShiftKey, saved?: SavedReport, connection: ReportConnection = db) {
    if (saved?.exceeds_storage_budget) throw reportInputTooLarge();
    const taskRows = saved ? saved.report_tasks : await getShiftReportData(shift, connection);
    // Project fields in a fixed order so MySQL's JSON key ordering cannot change the revision.
    const tasks = taskRows?.map(task => ({
        id: task.id, name: task.name, notes: task.notes, reportStatus: task.reportStatus,
        carriedIn: task.carriedIn, completedAtDhaka: task.completedAtDhaka,
        startedAtDhaka: task.startedAtDhaka ?? undefined,
        nextShiftDate: task.nextShiftDate, nextShiftName: task.nextShiftName,
        ownerEmail: task.ownerEmail ?? undefined, dueAtDhaka: task.dueAtDhaka ?? undefined,
        blockerReason: task.blockerReason ?? undefined, blockerTicket: task.blockerTicket ?? undefined,
        overdue: task.overdue ? true : undefined, blocked: task.blocked ? true : undefined,
        handoverCount: task.handoverCount ? Number(task.handoverCount) : undefined,
    })) ?? null;
    const subject = saved?.report_subject ?? reportSubject(shift);
    const legacyText = tasks === null ? saved?.report_body ?? null : null;
    requireReportInputWithinBudget(tasks, legacyText);
    const content = { shift: { date: shift.date, name: shift.name }, subject, tasks, legacyText };
    const revision = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    return { ...content, revision, exceptions: tasks ? reportExceptions(tasks) : [] };
}

export async function getReportSnapshot(shift: ShiftKey) {
    return buildReportSnapshot(shift, await getSavedReport(shift));
}

export type ReportSnapshot = Awaited<ReturnType<typeof buildReportSnapshot>>;

export function reportSubject(shift: ShiftKey) {
    return `EOD shift report \u2014 ${shift.date} \u2014 ${shift.name}`;
}

export function reportEmailBody(shift: ShiftKey, format: ReportFormat, submittedBy?: string) {
    return [
        `Attached is the EOD shift report for ${shift.date} (${shift.name} shift, Asia/Dhaka).`,
        `Attachment format: ${format === "pdf" ? "PDF" : "Excel"}`,
        ...(submittedBy ? [`Submitted by: ${submittedBy}`] : []),
    ].join("\n");
}

// Preserve the text snapshot for deployments that still read the original delivery record.
export function reportText(shift: ShiftKey, tasks: ReportTask[], submittedBy?: string) {
    const summary = reportSummary(tasks);
    const exceptions = reportExceptions(tasks);
    const lines = [
        "EOD Task Management \u2014 Shift Report",
        `Shift start date: ${shift.date}`,
        `Shift: ${shift.name}`,
        "Time zone: Asia/Dhaka",
        ...(submittedBy ? [`Submitted by: ${submittedBy}`] : []),
        "",
        "Exceptions",
        ...(exceptions.length
            ? exceptions.map(task => `#${task.id} ${task.name} — ${task.reasons.join(", ")}`)
            : ["No exceptions recorded."]),
        "",
        `Total tasks: ${summary.total}`,
        `Completed: ${summary.completed}`,
        `Pending: ${summary.pending}`,
        `In progress: ${summary.inProgress}`,
        `Blocked: ${summary.blocked}`,
        `Handed over: ${summary.handedOver}`,
        `Missed checks: ${summary.missed}`,
    ];
    if (!tasks.length) lines.push("", "No tasks recorded for this shift.");
    for (const task of tasks) {
        lines.push("", `${task.name} \u2014 ${task.reportStatus}`);
        if (task.startedAtDhaka) lines.push(`Started: ${task.startedAtDhaka} (Dhaka)`);
        if (task.completedAtDhaka) lines.push(`Completed: ${task.completedAtDhaka} (Dhaka)`);
        const destination = reportDestination(task);
        if (destination) lines.push(`Handed to: ${destination}`);
        if (task.ownerEmail) lines.push(`Owner: ${task.ownerEmail}`);
        if (task.dueAtDhaka) lines.push(`Due (Dhaka): ${task.dueAtDhaka.replace("T", " ")}`);
        if (task.blockerTicket) lines.push(`Ticket: ${task.blockerTicket}`);
        if (task.blockerReason) lines.push(`Blocker: ${task.blockerReason}`);
        if (task.notes) lines.push(`Remarks: ${task.notes}`);
    }
    return lines.join("\n");
}
