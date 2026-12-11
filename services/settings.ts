import type { RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditUser } from "../lib/audit";
import type { OperatorAccess } from "../lib/permissions";
import { inTransaction } from "../lib/transaction";
import { getCurrentShiftKey } from "../lib/current-shift";

interface SettingsRow extends RowDataPacket {
    enabled: number;
    recipient_emails: string;
}

export async function saveEmailReportSettings(formData: { get(key: string): unknown }, access: OperatorAccess) {
    const rawRecipients = formData.get("recipientEmails");
    const rawEnabled = formData.get("automaticReports");
    if (rawEnabled !== null && rawEnabled !== "on" && rawEnabled !== "off") {
        return { status: "invalid" } as const;
    }
    const enabled = rawEnabled === null ? null : rawEnabled === "on";

    if (
        typeof rawRecipients !== "string" ||
        rawRecipients.length > 2000
    ) {
        return { status: "invalid" } as const;
    }

    const recipients = [
        ...new Set(
            rawRecipients
                .split(",")
                .map((email) => email.trim())
                .filter((email) => email.length > 0),
        ),
    ];

    const hasInvalidEmail = recipients.some(
        (email) =>
            email.length > 254 ||
            !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email),
    );

    if (
        recipients.length === 0 ||
        recipients.length > 10 ||
        hasInvalidEmail
    ) {
        return { status: "invalid" } as const;
    }

    await inTransaction(async connection => {
        const [[previous]] = await connection.execute<SettingsRow[]>(
            "SELECT enabled, recipient_emails FROM email_report_settings WHERE id = 1 FOR UPDATE",
        );
        const previousEnabled = Boolean(previous?.enabled);
        const nextEnabled = enabled ?? previousEnabled;
        const nextRecipients = recipients.join(", ");
        const recipientsChanged = (previous?.recipient_emails ?? "") !== nextRecipients;
        if (!recipientsChanged && previousEnabled === nextEnabled) return;

        await connection.execute(
            `INSERT INTO email_report_settings (id, enabled, recipient_emails) VALUES (1, ?, ?)
             ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), recipient_emails = VALUES(recipient_emails)`,
            [nextEnabled, nextRecipients],
        );
        if (previousEnabled !== nextEnabled) {
            const start = nextEnabled ? getCurrentShiftKey() : null;
            await connection.execute(
                "UPDATE email_report_settings SET next_report_date = ?, next_report_shift = ? WHERE id = 1",
                [start?.date ?? null, start?.name ?? null],
            );
        }
        await appendAuditEvent(connection, {
            action: "settings.report_email_changed", actor: auditUser(access),
            target: { type: "settings", id: "report_email" },
            details: { previousAutomatic: previousEnabled, automatic: nextEnabled, recipientsChanged, recipientCount: recipients.length },
        });
    });

    return { status: "saved" } as const;
}
