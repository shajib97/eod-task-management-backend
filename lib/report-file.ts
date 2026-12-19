import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import writeXlsxFile, { type CellObject, type SheetData } from "write-excel-file/node";
import { reportDestination, reportSummary, type ReportFormat, type ReportSnapshot } from "./report-snapshot";
import { RequestError } from "./request-error";
import { renderWithReportLimit } from "./report-limits";

// Use the full static release font. The standard hinted build omits Latin letters and digits.
const pdfFont = fileURLToPath(new URL("../assets/fonts/NotoSansBengali-Regular.ttf", import.meta.url));
const attachmentLimit = 10 * 1024 * 1024;

export async function createReportFile(report: ReportSnapshot, format: ReportFormat) {
    const content = await renderWithReportLimit(() => format === "pdf" ? renderPdf(report) : renderWorkbook(report));
    if (content.length > attachmentLimit) {
        throw new RequestError(413, "This report exceeds the 10 MB file limit.");
    }
    return {
        filename: `eod-shift-report-${report.shift.date}-${report.shift.name}.${format}`,
        contentType: format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        content,
    };
}

async function renderPdf(report: ReportSnapshot) {
    const pdf = new PDFDocument({
        size: "A4", margin: 42, font: pdfFont,
        info: { Title: report.subject, Author: "EOD Task Management" },
    });
    const file = buffer(pdf);
    pdf.fillColor("#b38b23").rect(pdf.x, pdf.y, 36, 4).fill().moveDown();
    pdf.fillColor("#172033").fontSize(22).text("EOD Shift Report");
    pdf.fontSize(11).fillColor("#43526a").text(`${report.shift.date}  |  ${report.shift.name} shift  |  Asia/Dhaka`);
    pdf.moveDown();

    if (report.tasks === null) {
        pdf.fillColor("#172033").text(report.legacyText ?? "");
    } else {
        pdf.fillColor("#172033").fontSize(15).text("Exceptions");
        if (!report.exceptions.length) {
            pdf.fontSize(10).fillColor("#43526a").text("No exceptions recorded.");
        }
        for (const task of report.exceptions) {
            if (pdf.y > pdf.page.height - pdf.page.margins.bottom - 70) pdf.addPage();
            pdf.fillColor("#172033").fontSize(11).text(`#${task.id}  ${task.name}`);
            pdf.fontSize(10).fillColor("#43526a").text(`${task.reasons.join("  |  ")}  |  ${task.status}`);
            if (task.ownerEmail) pdf.text(`Owner: ${task.ownerEmail}`);
            if (task.dueAtDhaka) pdf.text(`Due (Dhaka): ${task.dueAtDhaka.replace("T", " ")}`);
            if (task.blockerTicket) pdf.text(`Ticket: ${task.blockerTicket}`);
            if (task.blockerReason) pdf.text(`Blocker: ${task.blockerReason}`);
            pdf.moveDown(0.4);
        }
        pdf.moveDown(0.5);
        pdf.fillColor("#172033").fontSize(15).text("Full task list");
        const totals = reportSummary(report.tasks);
        pdf.fontSize(10).text(
            `Total: ${totals.total}    Completed: ${totals.completed}    Pending: ${totals.pending}    In progress: ${totals.inProgress}    Blocked: ${totals.blocked}    Handed over: ${totals.handedOver}    Missed: ${totals.missed}`,
        );
        pdf.moveDown();
        if (!report.tasks.length) pdf.text("No tasks recorded for this shift.");
        for (const task of report.tasks) {
            if (pdf.y > pdf.page.height - pdf.page.margins.bottom - 70) pdf.addPage();
            pdf.fillColor("#172033").fontSize(12).text(`#${task.id}  ${task.name}`);
            const info = [
                task.reportStatus,
                task.carriedIn ? "Received from an earlier shift" : "",
                task.startedAtDhaka ? `Started: ${task.startedAtDhaka}` : "",
                task.completedAtDhaka ? `Completed: ${task.completedAtDhaka}` : "",
                task.nextShiftDate && task.nextShiftName ? `Handed to: ${reportDestination(task)}` : "",
            ].filter(Boolean);
            pdf.fontSize(10).fillColor("#43526a").text(info.join("  |  "));
            if (task.ownerEmail) pdf.text(`Owner: ${task.ownerEmail}`);
            if (task.dueAtDhaka) pdf.text(`Due (Dhaka): ${task.dueAtDhaka.replace("T", " ")}`);
            if (task.blockerTicket) pdf.text(`Ticket: ${task.blockerTicket}`);
            if (task.blockerReason) pdf.fillColor("#172033").text(`Blocker: ${task.blockerReason}`, { lineGap: 2 });
            if (task.notes) pdf.fillColor("#172033").text(`Notes: ${task.notes}`, { lineGap: 2 });
            pdf.moveDown(0.6);
        }
    }
    pdf.end();
    return file;
}

function textCell(value: string, styles: Omit<CellObject, "value" | "type"> = {}): CellObject {
    // Task names and notes are untrusted text, so they must remain literal spreadsheet cells.
    return { type: String, value, ...styles };
}

const columns = [
    { label: "Task ID", width: 10 }, { label: "Task", width: 36 }, { label: "Status", width: 16 },
    { label: "Origin", width: 17 }, { label: "Started at (Dhaka)", width: 26 },
    { label: "Completed at (Dhaka)", width: 26 }, { label: "Handed to", width: 23 },
    { label: "Owner", width: 30 }, { label: "Due (Dhaka)", width: 22 },
    { label: "Blocker", width: 45 }, { label: "Ticket", width: 22 }, { label: "Notes", width: 64 },
];

function renderWorkbook(report: ReportSnapshot) {
    const rows: SheetData = [
        [textCell("EOD Shift Report", { columnSpan: columns.length, fontWeight: "bold", fontSize: 16, backgroundColor: "#f4d57e", height: 27 })],
        [textCell(`${report.shift.date}  |  ${report.shift.name} shift  |  Asia/Dhaka`, { columnSpan: columns.length })],
    ];
    if (report.tasks === null) {
        rows.push([textCell("Saved report text", { columnSpan: columns.length, fontWeight: "bold" })]);
        for (const line of (report.legacyText ?? "").split("\n")) {
            rows.push([textCell(line, { columnSpan: columns.length, wrap: true })]);
        }
    } else {
        rows.push([textCell("Exceptions", { columnSpan: columns.length, fontWeight: "bold", height: 22, backgroundColor: "#f4d57e" })]);
        if (report.exceptions.length) {
            rows.push(["Task ID", "Task", "Exceptions", "Status", "Owner", "Due (Dhaka)", "Ticket", "Blocker"]
                .map(label => textCell(label, { fontWeight: "bold", backgroundColor: "#e8eef5" })));
            for (const task of report.exceptions) {
                rows.push([
                    task.id,
                    textCell(task.name, { wrap: true }),
                    textCell(task.reasons.join(", "), { wrap: true }),
                    textCell(task.status),
                    textCell(task.ownerEmail ?? "", { wrap: true }),
                    textCell(task.dueAtDhaka?.replace("T", " ") ?? ""),
                    textCell(task.blockerTicket ?? "", { wrap: true }),
                    textCell(task.blockerReason ?? "", { wrap: true }),
                ]);
            }
        } else {
            rows.push([textCell("No exceptions recorded.", { columnSpan: columns.length })]);
        }
        rows.push([textCell("Full task list", { columnSpan: columns.length, fontWeight: "bold", height: 22, backgroundColor: "#f4d57e" })]);
        const totals = reportSummary(report.tasks);
        rows.push(
            [textCell(`Total: ${totals.total}    Completed: ${totals.completed}    Pending: ${totals.pending}    In progress: ${totals.inProgress}    Blocked: ${totals.blocked}    Handed over: ${totals.handedOver}    Missed: ${totals.missed}`, { columnSpan: columns.length })],
            columns.map(({ label }) => textCell(label, { fontWeight: "bold", backgroundColor: "#e8eef5", height: 20 })),
        );
        if (!report.tasks.length) rows.push([textCell("No tasks recorded for this shift.", { columnSpan: columns.length })]);
        for (const task of report.tasks) {
            rows.push([
                task.id,
                textCell(task.name, { wrap: true, alignVertical: "top" }),
                textCell(task.reportStatus),
                textCell(task.carriedIn ? "Earlier shift" : "Current shift"),
                textCell(task.startedAtDhaka ?? ""),
                textCell(task.completedAtDhaka ?? ""),
                textCell(reportDestination(task)),
                textCell(task.ownerEmail ?? ""),
                textCell(task.dueAtDhaka?.replace("T", " ") ?? ""),
                textCell(task.blockerReason ?? "", { wrap: true, alignVertical: "top" }),
                textCell(task.blockerTicket ?? "", { wrap: true }),
                textCell(task.notes ?? "", { wrap: true, alignVertical: "top" }),
            ]);
        }
    }
    return writeXlsxFile(rows, {
        sheet: "Shift report",
        columns: columns.map(({ width }) => ({ width })),
        stickyRowsCount: report.tasks === null ? 3 : 2,
    }).toBuffer();
}
