import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import writeXlsxFile, { type CellObject, type SheetData } from "write-excel-file/node";
import { reportDestination, reportSummary, type ReportFormat, type ReportSnapshot } from "./report-snapshot";
import { RequestError } from "./request-error";

// Use the full static release font. The standard hinted build omits Latin letters and digits.
const pdfFont = fileURLToPath(new URL("../assets/fonts/NotoSansBengali-Regular.ttf", import.meta.url));
const attachmentLimit = 10 * 1024 * 1024;

export async function createReportFile(report: ReportSnapshot, format: ReportFormat) {
    const content = await (format === "pdf" ? renderPdf(report) : renderWorkbook(report));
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
        const totals = reportSummary(report.tasks);
        pdf.fillColor("#172033").text(
            `Total: ${totals.total}    Completed: ${totals.completed}    Pending: ${totals.pending}    Handed over: ${totals.handedOver}`,
        );
        pdf.moveDown();
        if (!report.tasks.length) pdf.text("No tasks recorded for this shift.");
        for (const task of report.tasks) {
            if (pdf.y > pdf.page.height - pdf.page.margins.bottom - 70) pdf.addPage();
            pdf.fillColor("#172033").fontSize(12).text(`#${task.id}  ${task.name}`);
            const info = [
                task.reportStatus,
                task.carriedIn ? "Received from an earlier shift" : "",
                task.completedAtDhaka ? `Completed: ${task.completedAtDhaka}` : "",
                task.nextShiftDate && task.nextShiftName ? `Handed to: ${reportDestination(task)}` : "",
            ].filter(Boolean);
            pdf.fontSize(10).fillColor("#43526a").text(info.join("  |  "));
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

const columns = ["Task ID", "Task", "Status", "Origin", "Completed at (Dhaka)", "Handed to", "Notes"];

function renderWorkbook(report: ReportSnapshot) {
    const rows: SheetData = [
        [textCell("EOD Shift Report", { columnSpan: 7, fontWeight: "bold", fontSize: 16, backgroundColor: "#f4d57e", height: 27 })],
        [textCell(`${report.shift.date}  |  ${report.shift.name} shift  |  Asia/Dhaka`, { columnSpan: 7 })],
    ];
    if (report.tasks === null) {
        rows.push([textCell("Saved report text", { columnSpan: 7, fontWeight: "bold" })]);
        for (const line of (report.legacyText ?? "").split("\n")) {
            rows.push([textCell(line, { columnSpan: 7, wrap: true })]);
        }
    } else {
        const totals = reportSummary(report.tasks);
        rows.push(
            [textCell(`Total: ${totals.total}    Completed: ${totals.completed}    Pending: ${totals.pending}    Handed over: ${totals.handedOver}`, { columnSpan: 7 })],
            columns.map(label => textCell(label, { fontWeight: "bold", backgroundColor: "#e8eef5", height: 20 })),
        );
        if (!report.tasks.length) rows.push([textCell("No tasks recorded for this shift.", { columnSpan: 7 })]);
        for (const task of report.tasks) {
            rows.push([
                task.id,
                textCell(task.name, { wrap: true, alignVertical: "top" }),
                textCell(task.reportStatus),
                textCell(task.carriedIn ? "Earlier shift" : "Current shift"),
                textCell(task.completedAtDhaka ?? ""),
                textCell(reportDestination(task)),
                textCell(task.notes ?? "", { wrap: true, alignVertical: "top" }),
            ]);
        }
    }
    return writeXlsxFile(rows, {
        sheet: "Shift report",
        columns: [10, 36, 16, 17, 26, 23, 64].map(width => ({ width })),
        stickyRowsCount: report.tasks === null ? 3 : 4,
    }).toBuffer();
}
