import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { strFromU8, unzipSync } from "fflate";
import mysql from "mysql2/promise";
import nodemailer from "nodemailer";
import { maxReportTasks, renderWithReportLimit, requireReportInputWithinBudget } from "../lib/report-limits";

type AuditPage = Awaited<ReturnType<typeof import("../services/audit-events").getAuditEvents>>;
type CapturedMail = {
    text: string;
    to: string[];
    attachments?: { filename: string; contentType: string; content: Buffer }[];
};

test("report input and simultaneous renders are bounded", async () => {
    assert.throws(
        () => requireReportInputWithinBudget(Array.from({ length: maxReportTasks + 1 }, () => ({}))),
        { code: "REPORT_INPUT_LIMIT" },
    );
    const gate = new EventEmitter();
    const pending = once(gate, "finish");
    const renders = [renderWithReportLimit(() => pending), renderWithReportLimit(() => pending)];
    try {
        await assert.rejects(renderWithReportLimit(async () => {
            assert.fail("No rendering work should start beyond the concurrency limit");
        }), { code: "REPORT_BUSY" });
    } finally {
        gate.emit("finish");
        await Promise.all(renders);
    }
    assert.equal(await renderWithReportLimit(async () => "available"), "available");
});

test("invitation-only access, account throttling, workspace writes, report delivery and audit logging", {
    skip: !process.env.TEST_DATABASE_URL && "Provide a disposable empty MySQL database",
    timeout: 30000,
}, async (t) => {
    const target = new URL(process.env.TEST_DATABASE_URL!);
    assert.match(target.pathname, /^\/eod_[a-z0-9_]*test[a-z0-9_]*$/i);
    const setup = await mysql.createConnection({ uri: target.href, multipleStatements: true });
    t.after(() => setup.end());
    await setup.query("SET time_zone = '+00:00'");
    const [existing] = await setup.query<mysql.RowDataPacket[]>("SHOW TABLES");
    assert.equal(existing.length, 0, "Use an empty test database.");
    for (const path of [
        "better-auth-schema.sql", "schema/001-workspace.sql", "schema/002-auth-rate-limit.sql",
        "schema/003-audit-events.sql", "schema/004-report-attachments.sql",
        "schema/005-task-follow-up.sql",
        "schema/006-task-timing.sql",
        "schema/007-checklist-schedules.sql", "schema/008-report-exceptions.sql", "schema/009-session-revocation.sql",
        "schema/010-shift-task-removal.sql", "schema/011-report-recovery.sql", "schema/012-handover-report-progress.sql",
    ]) {
        await setup.query(await readFile(new URL("../" + path, import.meta.url), "utf8"));
    }
    await setup.query("INSERT INTO allowed_emails (email, role) VALUES ('officer@example.test', 'operator'), ('admin@example.test', 'admin')");
    const origin = "http://localhost:3000";
    const secret = "test-only-proxy-secret-with-at-least-32-bytes";
    Object.assign(process.env, {
        DB_HOST: target.hostname, DB_PORT: target.port || "3306",
        DB_USER: decodeURIComponent(target.username), DB_PASSWORD: decodeURIComponent(target.password),
        DB_NAME: target.pathname.slice(1), PORT: "0", HOST: "127.0.0.1",
        BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: "test-only-better-auth-secret-with-at-least-32-bytes",
        AUTH_PROXY_SECRET: secret, SMTP_USER: "sender@example.test", SMTP_PASSWORD: "fixture",
    });
    const delivered: CapturedMail[] = [];
    const recovery = new EventEmitter();
    const recoveryStarted = once(recovery, "started");
    const releaseRecovery = once(recovery, "release");
    const recoveryFinished = once(recovery, "finished");
    t.after(() => { recovery.emit("release"); });
    t.mock.method(nodemailer, "createTransport", () => ({
        close() {},
        async sendMail(mail: CapturedMail) {
            if (mail.to.includes("officer@example.test") && !delivered.some(entry => entry.to.includes("officer@example.test"))) {
                recovery.emit("started");
                await releaseRecovery;
                recovery.emit("finished");
            }
            delivered.push(mail);
            return { accepted: mail.to, rejected: [], messageId: "test-message" };
        },
    }));
    const { db } = await import("../lib/db");
    t.after(() => db.end());
    const { server } = await import("../server");
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    function request(path: string, { body, cookie, ip = "192.0.2.10", proxy = true }: {
        body?: object; cookie?: string; ip?: string; proxy?: boolean;
    } = {}) {
        const headers = new Headers({ origin });
        if (proxy) {
            headers.set("x-eod-auth-proxy-secret", secret);
            headers.set("x-eod-client-ip", ip);
        }
        if (cookie) headers.set("cookie", cookie);
        if (body) headers.set("content-type", "application/json");
        return fetch(base + path, { headers, redirect: "manual", ...(body && { method: "POST", body: JSON.stringify(body) }) });
    }

    assert.equal((await request("/health")).status, 200);
    const unready = await request("/ready");
    assert.equal(unready.status, 503);
    assert.deepEqual(await unready.json(), { status: "not-ready" });
    const unavailable = await request("/api/auth/sign-in/email", { body: { email: "officer@example.test", password: "fixture" } });
    assert.equal(unavailable.status, 503);
    const unavailableBody = await unavailable.json();
    assert.equal(unavailableBody.code, "DATABASE_NOT_READY");
    assert.ok(!JSON.stringify(unavailableBody).includes("acknowledged_at"));
    assert.equal((await request("/api/workspace/tasks")).status, 503);
    await setup.query(await readFile(new URL("../schema/013-handover-acknowledgment.sql", import.meta.url), "utf8"));
    await setup.query(await readFile(new URL("../schema/014-timed-checklists.sql", import.meta.url), "utf8"));
    const holidayMigration = await readFile(new URL("../schema/015-holiday-checklists.sql", import.meta.url), "utf8");
    const [holidaySchema, holidaySeed] = holidayMigration.split("-- Seed holiday checklists");
    assert.ok(holidaySeed);
    await setup.query(holidaySchema);
    // Existing morning templates and generated task rows retain their relative order.
    const [legacyFirst] = await setup.execute<mysql.ResultSetHeader>("INSERT INTO task_templates (name, shift_name) VALUES ('Z legacy ordering', 'morning')");
    const [legacySecond] = await setup.execute<mysql.ResultSetHeader>("INSERT INTO task_templates (name, shift_name) VALUES ('A legacy ordering', 'morning')");
    await setup.execute(
        "INSERT INTO shift_tasks (name, template_id, shift_date, shift_name, origin_shift_date, origin_shift_name) VALUES (?, ?, '2020-01-01', 'morning', '2020-01-01', 'morning')",
        ["A legacy ordering", legacySecond.insertId],
    );
    await setup.query(await readFile(new URL("../schema/016-template-order.sql", import.meta.url), "utf8"));
    const [legacyPositions] = await setup.execute<mysql.RowDataPacket[]>("SELECT id, display_order FROM task_templates ORDER BY display_order");
    assert.deepEqual(legacyPositions.map(row => [row.id, row.display_order]), [[legacyFirst.insertId, 1], [legacySecond.insertId, 2]]);
    const [[legacyOrderedTask]] = await setup.execute<mysql.RowDataPacket[]>("SELECT template_order FROM shift_tasks WHERE template_id = ?", [legacySecond.insertId]);
    assert.equal(legacyOrderedTask.template_order, 2);
    await setup.execute("DELETE FROM shift_tasks WHERE template_id = ?", [legacySecond.insertId]);
    await setup.execute("DELETE FROM task_templates WHERE id IN (?, ?)", [legacyFirst.insertId, legacySecond.insertId]);
    // Allow the short failed-readiness cache to expire.
    await delay(1_100);
    const ready = await request("/ready");
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { status: "ready" });

    assert.equal((await request("/api/auth/ok", { proxy: false })).status, 403);
    const password = "initial-test-password";
    for (let attempt = 0; attempt < 3; attempt++) {
        assert.equal((await request("/api/auth/sign-in/email", {
            body: { email: "missing@example.test", password },
        })).status, 401);
    }
    assert.equal((await request("/api/auth/sign-in/email", {
        body: { email: "missing@example.test", password },
    })).status, 429);

    const { auth } = await import("../lib/auth");
    const { inviteApprovedUser } = await import("../services/invitations");
    const { internalAdapter, password: credential } = await auth.$context;
    const oldAccount = await internalAdapter.createUser({
        email: "officer@example.test", name: "Legacy account", emailVerified: false,
    }, { method: "email-password" });
    await internalAdapter.createAccount({
        userId: oldAccount.id, providerId: "credential", accountId: oldAccount.id,
        password: await credential.hash(password),
    });

    const officerEmail = "officer@example.test";
    const adminEmail = "admin@example.test";
    const officerIp = "192.0.2.11";
    const adminIp = "192.0.2.12";
    const newPassword = "replacement-test-password";
    const resetRequest = (email: string, ip: string) => request("/api/auth/request-password-reset", { body: { email }, ip });
    const signIn = (email: string, password: string, ip: string) => request("/api/auth/sign-in/email", { body: { email, password }, ip });
    const api = (path: string, cookie: string, body?: object) => request("/api/workspace" + path, { cookie, body });

    const signUp = await request("/api/auth/sign-up/email", {
        body: { email: adminEmail, name: "Test", password }, ip: adminIp,
    });
    assert.equal(signUp.status, 404);
    assert.equal((await request("/api/auth/verify-email?token=old-token", { ip: officerIp })).status, 404);
    assert.equal((await request("/api/auth/send-verification-email", { body: { email: officerEmail }, ip: officerIp })).status, 404);
    assert.equal((await signIn(officerEmail, password, officerIp)).status, 403);
    assert.equal(delivered.length, 0, "Blocked sign-ins and legacy verification routes must not send email");

    async function latestPasswordLink(email: string, hours: number) {
        const link = delivered.filter(mail => mail.to.includes(email)).at(-1)?.text.match(/https?:\/\/[^\s]+/)?.[0];
        assert.ok(link);
        const url = new URL(link);
        const token = url.pathname.split("/").at(-1);
        const record = await internalAdapter.findVerificationValue("reset-password:" + token);
        assert.ok(record);
        const remaining = record.expiresAt.getTime() - Date.now();
        assert.ok(Math.abs(remaining - hours * 3_600_000) < 60_000, "Unexpected link lifetime");
        return url;
    }

    async function pickUpPasswordLink(email: string, ip: string, hours = 24) {
        const url = await latestPasswordLink(email, hours);
        assert.equal(url.origin, origin);
        const callback = await request(url.pathname + url.search, { ip });
        assert.equal(callback.status, 302);
        const token = new URL(callback.headers.get("location")!, origin).searchParams.get("token");
        assert.ok(token);
        assert.equal((await request("/api/auth/reset-password", { body: { token, newPassword }, ip })).status, 200);
        assert.equal((await request("/api/auth/reset-password", { body: { token, newPassword }, ip })).status, 400);
        const response = await signIn(email, newPassword, ip);
        assert.equal(response.status, 200);
        const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
        assert.ok(cookie.includes("session_token"));
        return cookie;
    }

    assert.deepEqual(await inviteApprovedUser(adminEmail), { invitation: "sent" });
    const admin = await pickUpPasswordLink(adminEmail, adminIp);
    const pendingRecovery = resetRequest(officerEmail, officerIp);
    try {
        const response = await Promise.race([
            pendingRecovery,
            delay(1500, undefined, { ref: false }).then(() => { throw new Error("Public recovery waited for SMTP"); }),
        ]);
        assert.equal(response.status, 200);
        await recoveryStarted;
        assert.equal(delivered.some(mail => mail.to.includes(officerEmail)), false);
    } finally {
        recovery.emit("release");
    }
    await recoveryFinished;
    await latestPasswordLink(officerEmail, 1);
    assert.equal((await resetRequest(officerEmail, "192.0.2.99")).status, 200);
    await setup.execute("UPDATE auth_rate_limit SET count = 100 WHERE `key` LIKE 'eod:recovery-email-total:%'");
    assert.deepEqual(await inviteApprovedUser(officerEmail), { invitation: "sent" });
    const officer = await pickUpPasswordLink(officerEmail, officerIp);
    const [[remainingPasswordLinks]] = await setup.execute<(mysql.RowDataPacket & { total: number })[]>(
        "SELECT COUNT(*) AS total FROM verification WHERE value = ? AND identifier LIKE 'reset-password:%'",
        [oldAccount.id],
    );
    assert.equal(remainingPasswordLinks.total, 0, "A finished reset must invalidate other issued links");
    assert.equal((await signIn(officerEmail, password, officerIp)).status, 401);
    assert.equal(delivered.filter(mail => mail.to.includes(officerEmail)).length, 2);

    const invitedEmail = "invitee@example.test";
    assert.equal((await api("/users", officer, { email: invitedEmail, role: "operator" })).status, 403);
    const approved = await api("/users", admin, { email: invitedEmail, role: "operator" });
    assert.deepEqual(await approved.json(), { invitation: "sent" });
    const approvalRequestId = approved.headers.get("x-request-id");
    assert.match(approvalRequestId ?? "", /^[a-f\d-]{36}$/);
    assert.deepEqual(await (await api("/users/invite", admin, { email: invitedEmail })).json(), { invitation: "throttled" });
    assert.equal(delivered.filter(mail => mail.to.includes(invitedEmail)).length, 1);
    const users = await (await api("/users", admin)).json();
    assert.equal(users.find((user: { email: string }) => user.email === invitedEmail).accountReady, 0);
    const { consumeAuthQuota } = await import("../lib/auth-quota");
    const saturatedIp = "192.0.2.40";
    for (let attempt = 0; attempt < 10; attempt++) {
        assert.equal(await consumeAuthQuota("signin-source", JSON.stringify([officerEmail, saturatedIp]), 10, 900_000), true);
    }
    assert.equal((await signIn(officerEmail.toUpperCase(), newPassword, saturatedIp)).status, 429);
    assert.equal((await signIn(officerEmail, newPassword, "192.0.2.41")).status, 200);
    assert.equal((await api("/settings/email", officer)).status, 403);
    assert.equal((await api("/settings/email", admin, { recipientEmails: "recipient@example.test", automaticReports: "on" })).status, 200);
    assert.equal((await api("/settings/email", admin, { recipientEmails: "reports@example.test" })).status, 200);
    assert.equal((await (await api("/settings/email", admin)).json()).enabled, true);
    assert.deepEqual(await (await api("/tasks", officer, { name: "  " })).json(), { status: "invalid" });

    const shift = await (await api("/shifts/current", officer)).json();
    const currentTasksUrl = `/tasks?date=${shift.date}&shift=${shift.name}`;
    assert.equal((await api("/tasks", officer, { name: "Audit task" })).status, 204);
    const [task] = await (await api(currentTasksUrl, officer)).json();
    assert.equal(task.startedAtDhaka, null);
    assert.equal(task.completedAtDhaka, null);
    const setStatus = (cookie: string, task: { id: number; followUpRevision: number }, status: string) =>
        api("/tasks/status", cookie, { id: String(task.id), revision: String(task.followUpRevision), status });
    for (const revision of [undefined, "4294967296"]) {
        const invalid = await api("/tasks/status", officer, { id: String(task.id), revision, status: "In progress" });
        assert.equal(invalid.status, 400);
        assert.equal((await invalid.json()).code, "TASK_REVISION_REQUIRED");
    }
    assert.equal((await setStatus(officer, task, "Completed")).status, 409);
    assert.equal((await setStatus(officer, task, "In progress")).status, 204);
    const [started] = await (await api(currentTasksUrl, officer)).json();
    assert.equal(started.status, "In progress");
    assert.match(started.startedAtDhaka, /^\d{2}-\d{2}-\d{4} \d{2}:\d{2}:\d{2} [AP]M$/);
    assert.equal(started.completedAtDhaka, null);
    assert.equal((await setStatus(officer, started, "In progress")).status, 204);
    assert.equal((await setStatus(officer, started, "Completed")).status, 204);
    const [completed] = await (await api(currentTasksUrl, officer)).json();
    assert.equal(completed.status, "Completed");
    assert.equal(completed.startedAtDhaka, started.startedAtDhaka);
    assert.match(completed.completedAtDhaka, /^\d{2}-\d{2}-\d{4} \d{2}:\d{2}:\d{2} [AP]M$/);
    const [[timing]] = await setup.execute<mysql.RowDataPacket[]>(
        "SELECT TIMESTAMPDIFF(SECOND, started_at, completed_at) AS elapsed FROM shift_tasks WHERE id = ?", [task.id],
    );
    assert.ok(typeof timing.elapsed === "number" && timing.elapsed >= 0);
    assert.equal((await setStatus(officer, completed, "In progress")).status, 409);
    const [audit] = await (await api("/task-history", officer)).json();
    assert.equal(audit.changedByEmail, "officer@example.test");
    const note = "Private task note excluded from the audit log";
    assert.equal((await (await api("/tasks/notes", officer, {
        id: String(task.id), notes: note, originalNotes: "",
    })).json()).success, true);
    const [[zone]] = await db.query<mysql.RowDataPacket[]>("SELECT @@session.time_zone AS zone");
    assert.equal(zone.zone, "+00:00");

    await setup.query("SELECT GET_LOCK('eod_task_management.handovers', 0)");
    try {
        assert.deepEqual(await (await api("/shifts/sync", officer, {})).json(), { success: true });
    } finally {
        await setup.query("SELECT RELEASE_LOCK('eod_task_management.handovers')");
    }

    const report = { date: "2020-01-01", shift: "night" };
    const reportQuery = new URLSearchParams(report);
    const notes = "\u09b6\u09bf\u09ab\u099f review & follow-up";
    const [exportTask] = await setup.execute<mysql.ResultSetHeader>(
        "INSERT INTO shift_tasks (name, shift_date, shift_name, status, notes) VALUES (?, ?, ?, 'Completed', ?)",
        ["=1+1", report.date, report.shift, "Original note"],
    );
    const oldPreview = await (await api(`/reports/snapshot?${reportQuery}`, officer)).json();
    await setup.execute("UPDATE shift_tasks SET notes = ? WHERE id = ?", [notes, exportTask.insertId]);
    const beforeStaleSend = delivered.length;
    assert.equal((await (await api("/reports/send", officer, {
        ...report, format: "xlsx", revision: oldPreview.revision,
    })).json()).status, "changed");
    assert.equal(delivered.length, beforeStaleSend);
    assert.equal((await api(`/reports/file?${reportQuery}&format=pdf&revision=${oldPreview.revision}`, officer)).status, 409);
    assert.equal((await request(`/api/workspace/reports/file?${reportQuery}&format=pdf`)).status, 401);
    assert.equal((await api(`/reports/file?${reportQuery}&format=csv`, officer)).status, 400);
    const preview = await (await api(`/reports/snapshot?${reportQuery}`, officer)).json();
    assert.equal(preview.tasks[0].startedAtDhaka, undefined, "A historical completion has no invented start time");
    const pdf = await api(`/reports/file?${reportQuery}&format=pdf&view=inline&revision=${preview.revision}`, officer);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(pdf.headers.get("cache-control"), "no-store");
    assert.match(pdf.headers.get("content-disposition") ?? "", /^inline;.*\.pdf"$/);
    const pdfBytes = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    assert.ok(pdfBytes.startsWith("%PDF-"));
    // The font's PDF character map must contain glyphs for the English heading and Bangla note.
    const unicodeRef = /\/ToUnicode (\d+) 0 R/.exec(pdfBytes)?.[1];
    assert.ok(unicodeRef, "The PDF should embed a Unicode text map");
    const unicodeStream = new RegExp(`\n${unicodeRef} 0 obj\\b[\\s\\S]*?\\bstream\\r?\\n([\\s\\S]*?)\\r?\\nendstream`)
        .exec(pdfBytes)?.[1];
    assert.ok(unicodeStream);
    const mappings = inflateSync(Buffer.from(unicodeStream, "latin1")).toString("ascii");
    assert.match(mappings, /<0045>\s+<004f>\s+<0044>/i);
    assert.match(mappings, /<09b6>/i);
    const excel = await api(`/reports/file?${reportQuery}&format=xlsx&revision=${preview.revision}`, officer);
    assert.equal(excel.status, 200);
    assert.match(excel.headers.get("content-disposition") ?? "", /^attachment;.*\.xlsx"$/);
    const excelCells = (content: Uint8Array) => {
        const files = unzipSync(content);
        const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]);
        assert.ok(!/<f[\s>]/.test(sheet), "Formula-like task names must stay literal");
        return strFromU8(files["xl/sharedStrings.xml"] ?? files["xl/worksheets/sheet1.xml"]);
    };
    const excelText = excelCells(new Uint8Array(await excel.arrayBuffer()));
    assert.match(excelText, /=1\+1/);
    assert.ok(excelText.includes(notes.replace("&", "&amp;")));
    const { shiftReportLockName } = await import("../lib/shift-report-lock");
    const shiftLock = shiftReportLockName({ date: report.date, name: "night" });
    const workerLock = "eod_task_management.report_delivery";

    await setup.query("SELECT GET_LOCK(?, 0)", [shiftLock]);
    try {
        assert.equal((await (await api("/reports/send", officer, report)).json()).status, "busy");
    } finally {
        await setup.query("SELECT RELEASE_LOCK(?)", [shiftLock]);
    }
    await setup.query("SELECT GET_LOCK(?, 0)", [workerLock]);
    try {
        assert.equal((await (await api("/reports/send", officer, {
            ...report, format: "xlsx", revision: preview.revision,
        })).json()).status, "sent");
    } finally {
        await setup.query("SELECT RELEASE_LOCK(?)", [workerLock]);
    }
    assert.equal((await (await api("/reports/send", officer, report)).json()).status, "already-sent");
    assert.match(delivered.at(-1)?.text ?? "", /Submitted by: officer@example\.test/);
    const excelAttachment = delivered.at(-1)?.attachments?.[0];
    assert.ok(excelAttachment);
    assert.equal(excelAttachment.filename, "eod-shift-report-2020-01-01-night.xlsx");
    assert.equal(excelAttachment.contentType, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(excelCells(excelAttachment.content), excelText);
    assert.ok(!delivered.at(-1)?.text.includes(notes), "The task details belong in the attachment");
    const sentExcel = await (await api(`/reports/delivery?${reportQuery}`, officer)).json();
    assert.equal(sentExcel.attachmentFormat, "xlsx");
    const previousReportUrl = "/reports/previous-delivery?date=2020-01-02&shift=morning";
    assert.equal((await api(previousReportUrl, "")).status, 401);
    assert.equal((await api("/reports/previous-delivery?date=2020-02-30&shift=morning", officer)).status, 400);
    assert.deepEqual(await (await api(previousReportUrl, officer)).json(), {
        shift: { date: "2020-01-01", name: "night" }, deliveryStatus: "Sent",
    });
    assert.deepEqual(await (await api("/reports/previous-delivery?date=2020-01-02&shift=evening", officer)).json(), {
        shift: { date: "2020-01-02", name: "morning" }, deliveryStatus: null,
    });
    await setup.execute("UPDATE shift_tasks SET notes = 'Updated after sending' WHERE id = ?", [exportTask.insertId]);
    const saved = await (await api(`/reports/snapshot?${reportQuery}`, officer)).json();
    assert.equal(saved.revision, preview.revision);
    assert.equal(saved.tasks[0].notes, notes);

    const scheduled = { date: "2020-01-02", name: "night" } as const;
    const { prepareScheduledReports } = await import("../lib/queue-shift-report");
    const { getNextShiftKey } = await import("../lib/current-shift");
    const { deliverShiftReports } = await import("../lib/deliver-shift-reports");
    async function setReportCursor(shift: { date: string; name: string }) {
        await setup.execute("UPDATE email_report_settings SET next_report_date = ?, next_report_shift = ? WHERE id = 1", [shift.date, shift.name]);
    }
    async function prepareOneReport(shift: Parameters<typeof getNextShiftKey>[0]) {
        await setReportCursor(shift);
        return prepareScheduledReports(getNextShiftKey(shift));
    }
    assert.deepEqual(await prepareOneReport(scheduled), { queued: 1, existing: 0, failed: 0 });
    assert.deepEqual(await prepareOneReport(scheduled), { queued: 0, existing: 1, failed: 0 });
    const scheduledLock = shiftReportLockName(scheduled);
    await setup.query("SELECT GET_LOCK(?, 0)", [scheduledLock]);
    try {
        await setup.execute("UPDATE shift_report_deliveries SET delivery_status = 'Sending' WHERE shift_date = ?", [scheduled.date]);
        await deliverShiftReports();
        const [[active]] = await setup.query<mysql.RowDataPacket[]>("SELECT delivery_status FROM shift_report_deliveries WHERE shift_date = ?", [scheduled.date]);
        assert.equal(active.delivery_status, "Sending", "Scheduled recovery must respect the live sender's lock");
    } finally {
        await setup.query("SELECT RELEASE_LOCK(?)", [scheduledLock]);
    }
    await deliverShiftReports();
    const [[recovered]] = await setup.query<mysql.RowDataPacket[]>("SELECT delivery_status FROM shift_report_deliveries WHERE shift_date = ?", [scheduled.date]);
    assert.equal(recovered.delivery_status, "Uncertain");
    const review = { date: scheduled.date, shift: scheduled.name, attempts: "0", decision: "delivered", confirmed: "yes" };
    assert.equal((await api("/reports/review", officer, review)).status, 403);
    assert.equal((await (await api("/reports/review", admin, { ...review, confirmed: "" })).json()).status, "review-confirm");
    assert.equal((await (await api("/reports/review", admin, { ...review, attempts: "1" })).json()).status, "review-stale");
    assert.equal((await (await api("/reports/review", admin, review)).json()).status, "reviewed-delivered");
    const verified = await (await api(`/reports/delivery?date=${scheduled.date}&shift=${scheduled.name}`, admin)).json();
    assert.equal(verified.deliveryStatus, "Sent");
    assert.equal(verified.sentAtDhaka, null, "A manual verification must not fabricate an SMTP timestamp");
    assert.ok(verified.verifiedAtDhaka);

    const queued = { date: "2020-01-03", name: "night" } as const;
    assert.deepEqual(await prepareOneReport(queued), { queued: 1, existing: 0, failed: 0 });
    await api("/settings/email", admin, { recipientEmails: "updated@example.test", automaticReports: "off" });
    const manualQueued = { date: queued.date, shift: queued.name };
    assert.equal((await (await api("/reports/send", officer, manualQueued)).json()).status, "sent");
    assert.deepEqual(delivered.at(-1)?.to, ["reports@example.test"]);
    const delivery = await (await api(`/reports/delivery?date=${queued.date}&shift=${queued.name}`, officer)).json();
    assert.equal(delivery.deliveryStatus, "Sent");
    assert.equal(delivery.requestedByEmail, officerEmail);
    assert.equal(delivery.attachmentFormat, "pdf");
    assert.match(delivery.reportBody, /No tasks recorded/);
    assert.equal(delivered.at(-1)?.attachments?.[0]?.contentType, "application/pdf");
    assert.equal((await (await api("/reports/send", officer, manualQueued)).json()).status, "already-sent");

    const workerReport = { date: "2020-01-04", name: "night" } as const;
    assert.equal((await api("/settings/email", admin, { recipientEmails: "updated@example.test", automaticReports: "on" })).status, 200);
    assert.deepEqual(await prepareOneReport(workerReport), { queued: 1, existing: 0, failed: 0 });
    await deliverShiftReports();
    assert.equal(delivered.at(-1)?.attachments?.[0]?.filename, "eod-shift-report-2020-01-04-night.pdf");
    assert.deepEqual(delivered.at(-1)?.to, ["updated@example.test"]);
    const retryReport = { date: "2020-01-07", name: "evening" } as const;
    assert.deepEqual(await prepareOneReport(retryReport), { queued: 1, existing: 0, failed: 0 });
    await setup.execute(
        `UPDATE shift_report_deliveries SET delivery_status = 'Uncertain', attempts = 1, attachment_format = 'xlsx'
         WHERE shift_date = ? AND shift_name = ?`,
        [retryReport.date, retryReport.name],
    );
    const beforeRetry = delivered.length;
    await deliverShiftReports();
    assert.equal(delivered.length, beforeRetry);
    assert.equal((await (await api("/reports/review", admin, {
        date: retryReport.date, shift: retryReport.name, attempts: "1", decision: "retry", confirmed: "yes",
    })).json()).status, "reviewed-queued");
    await deliverShiftReports();
    assert.equal(delivered.length, beforeRetry + 1);
    assert.match(delivered.at(-1)?.attachments?.[0]?.filename ?? "", /\.xlsx$/);

    const expectedDates = ["2020-02-04 night", "2020-02-05 morning", "2020-02-05 evening", "2020-02-05 night"];
    const interruptedAt = { date: "2020-02-04", name: "night" } as const;
    const resumedAt = { date: "2020-02-06", name: "morning" } as const;
    const oversizedTasks = Array.from({ length: maxReportTasks + 1 }, (_, index) => `Report task ${index + 1}`);
    await setup.execute(
        `INSERT INTO shift_tasks (name, shift_date, shift_name, status)
         VALUES ${oversizedTasks.map(() => "(?, ?, ?, 'Completed')").join(", ")}`,
        oversizedTasks.flatMap(name => [name, interruptedAt.date, interruptedAt.name]),
    );
    await setReportCursor(interruptedAt);
    const firstMissedLock = shiftReportLockName(interruptedAt);
    await setup.query("SELECT GET_LOCK(?, 0)", [firstMissedLock]);
    try {
        assert.equal((await prepareScheduledReports(resumedAt)).queued, 0);
    } finally {
        await setup.query("SELECT RELEASE_LOCK(?)", [firstMissedLock]);
    }
    assert.deepEqual(await prepareScheduledReports(resumedAt), { queued: expectedDates.length - 1, existing: 0, failed: 1 });
    assert.deepEqual(await prepareScheduledReports(resumedAt), { queued: 0, existing: 0, failed: 0 });
    const [missed] = await setup.execute<mysql.RowDataPacket[]>(
        `SELECT CONCAT(DATE_FORMAT(shift_date, '%Y-%m-%d'), ' ', shift_name) AS shiftKey, delivery_status FROM shift_report_deliveries
         WHERE shift_date BETWEEN '2020-02-04' AND '2020-02-06' ORDER BY id`,
    );
    assert.deepEqual(missed.map(row => row.shiftKey), expectedDates);
    assert.equal(missed[0].delivery_status, "Failed");

    const legacyReport = { date: "2020-01-05", shift: "night" };
    const legacyQuery = new URLSearchParams(legacyReport);
    const legacyText = "Saved before file exports were added.\nHistoric notes.";
    await setup.execute(
        `INSERT INTO shift_report_deliveries
             (shift_date, shift_name, recipient_emails, report_subject, report_body, delivery_status)
         VALUES (?, ?, ?, 'Legacy report', ?, 'Sent')`,
        [legacyReport.date, legacyReport.shift, officerEmail, legacyText],
    );
    const legacy = await (await api(`/reports/snapshot?${legacyQuery}`, officer)).json();
    assert.equal(legacy.tasks, null);
    assert.equal(legacy.legacyText, legacyText);
    const legacyXlsx = await api(`/reports/file?${legacyQuery}&format=xlsx`, officer);
    assert.match(excelCells(new Uint8Array(await legacyXlsx.arrayBuffer())), /Historic notes/);
    const oversizedReport = { date: "2020-01-06", shift: "night" };
    await setup.execute(
        `INSERT INTO shift_report_deliveries
             (shift_date, shift_name, recipient_emails, report_subject, report_body, delivery_status)
         VALUES (?, ?, ?, 'Oversized fixture', ?, 'Sent')`,
        [oversizedReport.date, oversizedReport.shift, officerEmail, "a".repeat(512 * 1024 + 1)],
    );
    const oversized = await api(`/reports/file?${new URLSearchParams(oversizedReport)}&format=pdf`, officer);
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).code, "REPORT_INPUT_LIMIT");

    assert.equal((await request("/api/auth/sign-out", { cookie: officer, body: {} })).status, 200);
    assert.equal((await api("/audit-events", officer)).status, 401);
    assert.equal((await request("/api/workspace/audit-events")).status, 401);
    const signedInAgain = await signIn(officerEmail, newPassword, "192.0.2.43");
    const freshOfficer = signedInAgain.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    assert.equal(signedInAgain.status, 200);
    assert.equal((await api("/audit-events", freshOfficer)).status, 403);
    for (const invalid of ["category=unknown", "requestId=invalid", "before=18446744073709551616", "from=2026-02-30", "from=2026-03-01&to=2026-02-01"]) {
        assert.equal((await api("/audit-events?" + invalid, admin)).status, 400);
    }

    const accessLog = await api("/audit-events?category=access", admin);
    assert.equal(accessLog.status, 200);
    assert.equal(accessLog.headers.get("cache-control"), "no-store");
    const { items: accessEvents }: AuditPage = await accessLog.json();
    assert.deepEqual(
        accessEvents.filter(event => event.requestId === approvalRequestId).map(event => event.action),
        ["access.invitation", "access.approved"],
    );
    const { items: approvalEvents }: AuditPage = await (await api("/audit-events?requestId=" + approvalRequestId, admin)).json();
    assert.deepEqual(approvalEvents.map(event => event.action), ["access.invitation", "access.approved"]);
    assert.ok(accessEvents.some(event =>
        event.action === "access.admin_denied" && event.actorEmail === officerEmail &&
        event.targetId === "/audit-events" && event.outcome === "denied",
    ));
    const { items: authEvents }: AuditPage = await (await api("/audit-events?category=auth", admin)).json();
    for (const action of ["auth.password_set", "auth.sign_in", "auth.session_ended"]) {
        assert.ok(authEvents.some(event => event.action === action && event.actorEmail === officerEmail), action);
    }
    assert.ok(authEvents.some(event =>
        event.action === "auth.sign_in" && event.outcome === "denied" &&
        event.details.reason === "invalid_credentials" && event.actorType === "anonymous" && event.targetId === officerEmail,
    ));
    const { items: taskEvents }: AuditPage = await (await api("/audit-events?category=tasks&outcome=success&actor=OFFICER%40EXAMPLE.TEST", admin)).json();
    for (const action of ["tasks.created", "tasks.status_changed", "tasks.notes_changed"]) {
        assert.ok(taskEvents.some(event => event.action === action && event.actorEmail === officerEmail && event.targetId === String(task.id)), action);
    }
    assert.ok(taskEvents.every(event => /^\d+$/.test(event.id) && event.actorRole === "operator"));
    const { items: reportEvents }: AuditPage = await (await api("/audit-events?category=reports", admin)).json();
    assert.ok(reportEvents.some(event => event.action === "reports.queued" && event.actorService === "report-worker"));
    assert.ok(reportEvents.some(event => event.action === "reports.delivery" && event.outcome === "uncertain"));
    assert.ok(reportEvents.some(event => event.action === "reports.reviewed" && event.actorEmail === adminEmail &&
        event.details.decision === "retry"));
    assert.ok(reportEvents.some(event => event.action === "reports.delivery" && event.outcome === "success" &&
        event.actorEmail === officerEmail && event.details.format === "xlsx"));
    const [workerSuccess, workerStart] = reportEvents.filter(event =>
        event.targetId === workerReport.date + " night" && event.action === "reports.delivery" && event.actorService === "report-worker",
    );
    assert.equal(workerSuccess?.outcome, "success");
    assert.equal(workerStart?.outcome, "started");
    assert.equal(workerSuccess.requestId, workerStart.requestId);
    const { items: settingsEvents }: AuditPage = await (await api("/audit-events?category=settings", admin)).json();
    assert.ok(settingsEvents.some(event => event.details.automatic === true && event.actorEmail === adminEmail));
    const payload = JSON.stringify([accessEvents, authEvents, taskEvents, reportEvents, settingsEvents]);
    for (const privateValue of [note, password, newPassword, secret, freshOfficer, "reports@example.test", "updated@example.test"]) {
        assert.ok(!payload.includes(privateValue));
    }
    const { items: viewEvents }: AuditPage = await (await api("/audit-events?category=audit", admin)).json();
    assert.ok(viewEvents.some(event => event.action === "audit.viewed" && event.actorEmail === adminEmail));

    // Cross a digit boundary above Number.MAX_SAFE_INTEGER to test numeric ordering and lossless cursors.
    const pageFixtures = Array.from({ length: 56 }, (_, index) => [
        String(9_999_999_999_999_980n + BigInt(index)),
        index === 55 ? "2030-01-02 18:00:00.000" : "2030-01-02 17:59:59.999",
        randomUUID(),
        String(index + 1),
    ]);
    await setup.query(
        `INSERT INTO audit_events (id, occurred_at, request_id, category, action, outcome, actor_type, target_type, target_id, details)
         VALUES ${pageFixtures.map(() => "(?, ?, ?, 'templates', 'templates.created', 'success', 'system', 'template', ?, JSON_OBJECT())").join(", ")}`,
        pageFixtures.flat(),
    );
    const dateFilter = "/audit-events?category=templates&from=2030-01-02&to=2030-01-02";
    const page1: AuditPage = await (await api(dateFilter, admin)).json();
    assert.equal(page1.items.length, 50);
    assert.equal(page1.items[0].id, pageFixtures[54][0]);
    assert.equal(page1.items[0].targetId, "55");
    assert.equal(page1.items[0].occurredAt, "2030-01-02T17:59:59.999Z");
    const cursor = page1.nextBefore;
    assert.ok(cursor);
    assert.equal(cursor, page1.items.at(-1)?.id);
    const page2: AuditPage = await (await api(dateFilter + "&before=" + cursor, admin)).json();
    assert.equal(page2.items.length, 5);
    assert.equal(page2.nextBefore, null);
    assert.deepEqual(
        [...page1.items, ...page2.items].map(event => event.id),
        pageFixtures.slice(0, 55).reverse().map(([id]) => id),
    );

    await setup.query("RENAME TABLE audit_events TO audit_events_unavailable");
    try {
        const failed = await api("/tasks", freshOfficer, { name: "Must roll back without audit" });
        assert.equal(failed.status, 500);
        const [[row]] = await setup.execute<mysql.RowDataPacket[]>(
            "SELECT COUNT(*) AS taskCount FROM shift_tasks WHERE name = ?", ["Must roll back without audit"],
        );
        assert.equal(row.taskCount, 0);
    } finally {
        await setup.query("RENAME TABLE audit_events_unavailable TO audit_events");
    }

    assert.equal((await request("/api/workspace/tasks/assignees")).status, 401);
    const assignees: { id: string; email: string }[] = await (await api("/tasks/assignees", freshOfficer)).json();
    assert.deepEqual(assignees.map(person => person.email), [adminEmail, officerEmail]);
    const owner = assignees[0];
    const pendingAccount = await internalAdapter.findUserByEmail(invitedEmail);
    assert.ok(pendingAccount);

    assert.equal((await api("/tasks", freshOfficer, { name: "Follow-up verification" })).status, 204);
    const taskQuery = `date=${shift.date}&shift=${shift.name}`;
    const list = async () => (await api("/tasks?" + taskQuery, freshOfficer)).json();
    const followUp = (await list()).find((entry: { name: string }) => entry.name === "Follow-up verification");
    assert.equal(followUp.followUpRevision, 0);
    assert.equal(followUp.ownerId, null);
    const reason = "Private incident description";
    const ticket = "INC-QA-123";
    const fields = {
        id: String(followUp.id), revision: "0", ownerId: owner.id, dueAtDhaka: "2020-01-15T09:48",
        blocked: "on", blockerReason: reason, blockerTicket: ticket,
    };
    const saveFollowUp = async (values: object) => (await api("/tasks/follow-up", freshOfficer, values)).json();
    assert.equal((await request("/api/workspace/tasks/follow-up", { body: fields })).status, 401);
    assert.equal((await saveFollowUp({ ...fields, ownerId: pendingAccount.user.id })).success, false);
    assert.equal((await saveFollowUp({ ...fields, dueAtDhaka: "2026-02-30T11:00" })).success, false);
    assert.equal((await saveFollowUp({ ...fields, blockerReason: "", blockerTicket: "" })).success, false);
    assert.equal((await (await api("/tasks/follow-up", admin, fields)).json()).success, true);
    const staleStart = await setStatus(freshOfficer, followUp, "In progress");
    assert.equal(staleStart.status, 409);
    assert.equal((await staleStart.json()).code, "TASK_CHANGED");
    assert.equal((await saveFollowUp({ ...fields, ownerId: "" })).success, false, "A stale save must not overwrite the owner");
    const readFollowUp = async () => (await list()).find((entry: { id: number }) => entry.id === followUp.id);
    const blockedTask = await readFollowUp();
    assert.equal(blockedTask.status, "Blocked");
    assert.equal(blockedTask.ownerEmail, adminEmail);
    assert.equal(blockedTask.dueAtDhaka, fields.dueAtDhaka);
    assert.equal(blockedTask.isOverdue, 1);
    assert.equal(blockedTask.blockerReason, reason);
    assert.equal(blockedTask.blockerTicket, ticket);
    const [[storedDue]] = await setup.execute<mysql.RowDataPacket[]>(
        "SELECT DATE_FORMAT(due_at, '%Y-%m-%d %H:%i') AS value FROM shift_tasks WHERE id = ?", [followUp.id],
    );
    assert.equal(storedDue.value, "2020-01-15 03:48");
    const followUpLog: AuditPage = await (await api("/audit-events?category=tasks", admin)).json();
    const followUpEvent = followUpLog.items.find(event => event.action === "tasks.follow_up_changed" && event.targetId === fields.id);
    assert.equal(followUpEvent?.details.ownerId, owner.id);
    assert.equal(followUpEvent?.details.hasBlockerReason, true);
    assert.ok(!JSON.stringify(followUpEvent).includes(reason));
    assert.ok(!JSON.stringify(followUpEvent).includes(ticket));
    assert.ok(followUpLog.items.some(event => event.action === "tasks.status_changed" && event.targetId === fields.id && event.details.to === "Blocked"));
    const workbook = await api(`/reports/file?${taskQuery}&format=xlsx`, freshOfficer);
    assert.equal(workbook.status, 200);
    const workbookText = excelCells(new Uint8Array(await workbook.arrayBuffer()));
    assert.ok(workbookText.includes(ticket) && workbookText.includes(reason) && workbookText.includes(adminEmail));
    assert.ok(workbookText.includes(completed.startedAtDhaka) && workbookText.includes(completed.completedAtDhaka));
    assert.ok(followUpLog.items.some(event => event.targetId === String(task.id) && event.details.to === "In progress" && event.details.startRecorded === true));

    const unblocked = { ...fields, revision: String(blockedTask.followUpRevision), blocked: null };
    assert.equal((await saveFollowUp(unblocked)).success, true);
    const pendingTask = await readFollowUp();
    assert.equal(pendingTask.status, "Pending");
    assert.equal(pendingTask.blockerTicket, null);
    assert.equal((await saveFollowUp({ ...fields, revision: String(pendingTask.followUpRevision), blockerReason: "" })).success, true);
    assert.equal((await setStatus(freshOfficer, await readFollowUp(), "In progress")).status, 204);
    const startedFollowUp = await readFollowUp();
    assert.equal(startedFollowUp.blockerTicket, null);
    assert.ok(startedFollowUp.startedAtDhaka);
    assert.equal((await saveFollowUp({ ...fields, revision: String(startedFollowUp.followUpRevision) })).success, true);
    const staleComplete = await setStatus(freshOfficer, startedFollowUp, "Completed");
    assert.equal(staleComplete.status, 409);
    assert.equal((await staleComplete.json()).code, "TASK_CHANGED");
    const blockedAfterStart = await readFollowUp();
    assert.equal(blockedAfterStart.status, "Blocked");
    assert.equal(blockedAfterStart.blockerTicket, ticket);
    assert.equal(blockedAfterStart.startedAtDhaka, startedFollowUp.startedAtDhaka);
    assert.equal((await saveFollowUp({ ...unblocked, revision: String(blockedAfterStart.followUpRevision) })).success, true);
    const readyToComplete = await readFollowUp();
    assert.equal(readyToComplete.status, "In progress");
    assert.equal((await setStatus(freshOfficer, readyToComplete, "Completed")).status, 204);
    const completedFollowUp = await readFollowUp();
    assert.equal(completedFollowUp.status, "Completed");
    assert.equal(completedFollowUp.isOverdue, 0);
    assert.equal(completedFollowUp.blockerTicket, null);
    assert.equal(completedFollowUp.ownerId, owner.id);
    assert.equal((await saveFollowUp({ ...fields, revision: String(completedFollowUp.followUpRevision) })).success, false);
    const staleReopen = await setStatus(freshOfficer, readyToComplete, "Pending");
    assert.equal(staleReopen.status, 409);
    assert.equal((await staleReopen.json()).code, "TASK_CHANGED");
    assert.equal((await readFollowUp()).status, "Completed");
    assert.equal((await setStatus(freshOfficer, completedFollowUp, "Pending")).status, 204);
    const reopened = await readFollowUp();
    assert.equal(reopened.startedAtDhaka, startedFollowUp.startedAtDhaka);
    assert.equal(reopened.completedAtDhaka, null);
    assert.equal((await saveFollowUp({ ...fields, revision: String(reopened.followUpRevision) })).success, true);

    const { handOverUnfinishedTasks } = await import("../lib/task-handovers");
    const nextShift = getNextShiftKey(shift);
    const connection = await db.getConnection();
    try {
        assert.ok(await handOverUnfinishedTasks(connection, shift, nextShift) >= 1);
    } finally {
        connection.release();
    }
    const received = (await (await api(`/tasks?date=${nextShift.date}&shift=${nextShift.name}`, freshOfficer)).json())
        .find((entry: { id: number }) => entry.id === followUp.id);
    assert.equal(received.carriedOver, 1);
    assert.equal(received.status, "Blocked");
    assert.equal(received.ownerId, owner.id);
    assert.equal(received.dueAtDhaka, fields.dueAtDhaka);
    assert.equal(received.blockerTicket, ticket);
    assert.equal(received.startedAtDhaka, startedFollowUp.startedAtDhaka);
    const transitions = (await (await api("/task-history", freshOfficer)).json())
        .filter((entry: { taskId: number }) => entry.taskId === followUp.id)
        .map((entry: { newStatus: string }) => entry.newStatus);
    assert.deepEqual(transitions, ["Blocked", "Pending", "Completed", "In progress", "Blocked", "In progress", "Blocked", "Pending", "Blocked"]);

    assert.equal((await api("/templates/holidays", freshOfficer)).status, 403);
    const fridayHoliday = { date: "2032-02-27", name: "Fixture holiday" };
    assert.equal((await api("/templates/holidays", admin, { ...fridayHoliday, date: "2032-02-30" })).status, 400);
    assert.equal((await api("/templates/holidays", admin, fridayHoliday)).status, 204);
    assert.deepEqual(await (await api("/templates/holidays", admin)).json(), [fridayHoliday]);
    const schedules = [
        { name: "Daily checklist fixture", shift: "morning" },
        { name: "Friday checklist fixture", shift: "morning", scheduleMode: "weekdays", weekdaysMask: "16" },
        { name: "Skip holidays checklist fixture", shift: "morning", scheduleMode: "daily", skipHolidays: "on" },
        { name: "Month-end checklist fixture", shift: "morning", scheduleMode: "month-end" },
        { name: "Holiday-only checklist fixture", shift: "morning", scheduleMode: "holidays" },
    ];
    for (const template of schedules) assert.equal((await api("/templates", admin, template)).status, 204);
    assert.equal((await api("/templates", admin, { name: "Invalid weekday fixture", shift: "morning", scheduleMode: "weekdays", weekdaysMask: "0" })).status, 400);
    const templates: { id: number; name: string; scheduleMode: string }[] = await (await api("/templates", admin)).json();
    const dailyTemplate = templates.find(template => template.name === schedules[0].name);
    assert.ok(dailyTemplate);
    assert.equal(dailyTemplate.scheduleMode, "daily");
    const { generateTasksForShift } = await import("../lib/task-templates");

    const evening = { date: "2032-02-28", name: "evening" } as const;
    const eveningNames = ["Zebra fixture", "Albatross fixture"];
    for (const name of eveningNames) {
        assert.equal((await api("/templates", admin, { name, shift: evening.name })).status, 204);
    }
    const eveningTemplates: { id: number; name: string; shift_name: string }[] =
        await (await api("/templates", admin)).json();
    const eveningChecklist = eveningTemplates.filter(template => template.shift_name === evening.name);
    assert.deepEqual(eveningChecklist.map(template => template.name), eveningNames);

    const scheduleConnection = await db.getConnection();
    try {
        // A partially generated shift must still follow the template order.
        await scheduleConnection.execute(
            `INSERT INTO shift_tasks (name, template_id, shift_date, shift_name, origin_shift_date, origin_shift_name)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [eveningNames[1], eveningChecklist[1].id, evening.date, evening.name, evening.date, evening.name],
        );
        await generateTasksForShift(scheduleConnection, evening);
        const eveningTasks: { name: string }[] =
            await (await api(`/tasks?date=${evening.date}&shift=${evening.name}`, freshOfficer)).json();
        assert.deepEqual(eveningTasks.map(task => task.name), eveningNames);

        for (const date of ["2032-02-27", "2032-02-27", "2032-02-28", "2032-02-29"]) {
            await generateTasksForShift(scheduleConnection, { date, name: "morning" });
        }
        const forDate = async (date: string) => (await (await api(`/tasks?date=${date}&shift=morning`, freshOfficer)).json())
            .map((entry: { name: string }) => entry.name);
        assert.deepEqual(await forDate("2032-02-27"), [schedules[0].name, schedules[1].name, schedules[4].name]);
        assert.deepEqual(await forDate("2032-02-28"), [schedules[0].name, schedules[4].name]);
        assert.deepEqual(await forDate("2032-02-29"), [schedules[0].name, schedules[2].name, schedules[3].name]);
        const change = { id: String(dailyTemplate.id), scheduleMode: "weekdays", weekdaysMask: "2" };
        assert.equal((await api("/templates/schedule", freshOfficer, change)).status, 403);
        assert.equal((await api("/templates/schedule", admin, change)).status, 204);
        await generateTasksForShift(scheduleConnection, { date: "2032-03-01", name: "morning" });
        assert.deepEqual(await forDate("2032-03-01"), [schedules[2].name]);
        assert.ok((await forDate("2032-02-27")).includes(schedules[0].name));
        assert.equal((await api("/templates/holidays/remove", admin, { date: fridayHoliday.date })).status, 204);
        assert.deepEqual(await (await api("/templates/holidays", admin)).json(), []);
    } finally {
        scheduleConnection.release();
    }

    // Review a morning after its cutoff, even though the task later moved and was resolved.
    const exceptionShift = { date: "2021-02-27", name: "morning" } as const;
    const historyShifts = [
        { date: "2021-02-26", name: "evening" },
        { date: "2021-02-26", name: "night" },
        exceptionShift,
        { date: "2021-02-27", name: "evening" },
        { date: "2021-02-27", name: "night" },
    ] as const;
    const [exceptionTask] = await setup.execute<mysql.ResultSetHeader>(
        `INSERT INTO shift_tasks (name, shift_date, shift_name, status, due_at, owner_user_id, blocker_reason, blocker_ticket, notes)
         VALUES ('Repeated blocked work', ?, 'evening', 'Blocked', ?, ?, ?, ?, 'Original handover note')`,
        [historyShifts[0].date, "2021-02-27 08:00:00", owner.id, "Waiting at handover", "INC-EXCEPTION"],
    );
    const [startedBeforeHandover] = await setup.execute<mysql.ResultSetHeader>(
        `INSERT INTO shift_tasks (name, shift_date, shift_name, status, started_at)
         VALUES ('Started before transfer', ?, 'morning', 'In progress', '2021-02-27 08:00:00')`,
        [exceptionShift.date],
    );
    await setup.execute(
        `INSERT INTO shift_tasks (name, shift_date, shift_name, status, due_at) VALUES
         ('Due after morning', ?, 'morning', 'Pending', '2021-02-27 10:00:00'),
         ('Completed work', ?, 'morning', 'Completed', '2021-02-27 07:00:00')`,
        [exceptionShift.date, exceptionShift.date],
    );
    const exceptionConnection = await db.getConnection();
    try {
        for (let index = 0; index < historyShifts.length - 1; index++) {
            await handOverUnfinishedTasks(exceptionConnection, historyShifts[index], historyShifts[index + 1]);
        }
    } finally {
        exceptionConnection.release();
    }
    const exceptionQuery = `date=${exceptionShift.date}&shift=${exceptionShift.name}`;
    const beforeLaterEdits = await (await api(`/reports/snapshot?${exceptionQuery}`, freshOfficer)).json();
    await setup.execute(
        `UPDATE shift_tasks
         SET status = 'Completed', due_at = NULL, owner_user_id = NULL, blocker_reason = NULL, blocker_ticket = NULL,
             notes = 'Later shift note', started_at = '2021-02-27 10:00:00'
         WHERE id = ?`,
        [exceptionTask.insertId],
    );
    const exceptionPreview = await (await api(`/reports/snapshot?${exceptionQuery}`, freshOfficer)).json();
    assert.equal(exceptionPreview.revision, beforeLaterEdits.revision);
    const historicalTask = exceptionPreview.tasks.find((task: { id: number }) => task.id === exceptionTask.insertId);
    assert.equal(historicalTask.notes, "Original handover note");
    assert.equal(historicalTask.startedAtDhaka, undefined);
    const timedTask = exceptionPreview.tasks.find((task: { id: number }) => task.id === startedBeforeHandover.insertId);
    assert.equal(timedTask.startedAtDhaka, "27-02-2021 02:00:00 PM");
    assert.equal(exceptionPreview.exceptions.length, 1);
    assert.deepEqual(exceptionPreview.exceptions[0].reasons, ["Overdue", "Blocked", "Carried over 3 times"]);
    assert.equal(exceptionPreview.exceptions[0].ownerEmail, adminEmail);
    assert.equal(exceptionPreview.exceptions[0].blockerTicket, "INC-EXCEPTION");
    assert.equal(exceptionPreview.exceptions[0].blockerReason, "Waiting at handover");
    assert.equal(exceptionPreview.exceptions[0].dueAtDhaka, "2021-02-27T14:00");
    const exceptionXlsx = await api(`/reports/file?${exceptionQuery}&format=xlsx&revision=${exceptionPreview.revision}`, freshOfficer);
    assert.equal(exceptionXlsx.status, 200);
    const exceptionText = excelCells(new Uint8Array(await exceptionXlsx.arrayBuffer()));
    assert.ok(exceptionText.indexOf("Exceptions") >= 0 && exceptionText.indexOf("Exceptions") < exceptionText.indexOf("Full task list"));
    assert.match(exceptionText, /Overdue, Blocked, Carried over 3 times/);
    assert.match(exceptionText, /Original handover note/);
    assert.doesNotMatch(exceptionText, /Later shift note/);
    const exceptionPdf = await api(`/reports/file?${exceptionQuery}&format=pdf&revision=${exceptionPreview.revision}`, freshOfficer);
    assert.equal(exceptionPdf.status, 200);
    assert.equal(Buffer.from(await exceptionPdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");

    await setup.execute(
        `UPDATE task_handovers
         SET progress_recorded_at_transfer = 0, notes_at_transfer = NULL, started_at_transfer = NULL
         WHERE from_shift_date = ? AND from_shift_name = ? AND task_id IN (?, ?)`,
        [exceptionShift.date, exceptionShift.name, exceptionTask.insertId, startedBeforeHandover.insertId],
    );
    const legacyProgress: { id: number; notes: string | null; startedAtDhaka: string | null }[] =
        await (await api(`/reports?${exceptionQuery}`, freshOfficer)).json();
    const legacyTask = legacyProgress.find(task => task.id === exceptionTask.insertId);
    assert.equal(legacyTask?.notes, null);
    assert.equal(legacyTask?.startedAtDhaka, null);
    assert.equal(legacyProgress.find(task => task.id === startedBeforeHandover.insertId)?.startedAtDhaka, "27-02-2021 02:00:00 PM");

    const browserSignIn = await request("/api/auth/sign-in/email", {
        body: { email: officerEmail, password: newPassword, rememberMe: false },
        ip: "192.0.2.42",
    });
    assert.equal(browserSignIn.status, 200);
    const idleCookie = browserSignIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const authSession = await (await request("/api/auth/get-session", { cookie: idleCookie })).json();
    const sessionId = authSession.session.id;
    const initial = await (await api("/session", idleCookie)).json();
    assert.ok(initial.remainingMs >= 890_000 && initial.remainingMs <= 900_000);
    assert.equal(Object.hasOwn(initial, "sessionId"), false);
    assert.ok(Date.parse(authSession.session.expiresAt) - Date.now() <= 900_000);

    const now = Date.now();
    await setup.execute(
        "UPDATE `session` SET updatedAt = ?, expiresAt = ? WHERE id = ?",
        [new Date(now - 120_000).toISOString().slice(0, -1), new Date(now + 780_000).toISOString().slice(0, -1), sessionId],
    );
    const before = await (await api("/session", idleCookie)).json();
    assert.ok(before.remainingMs >= 770_000 && before.remainingMs <= 780_000);
    assert.equal((await api("/shifts/sync", idleCookie, {})).status, 200);
    const afterSync = await (await api("/session", idleCookie)).json();
    assert.ok(afterSync.remainingMs <= before.remainingMs, "Background shift refresh must not extend the session");

    const touched = await api("/session/activity", idleCookie, { ageMs: 20_000 });
    assert.equal(touched.status, 200);
    const activity = await touched.json();
    assert.ok(activity.remainingMs >= 870_000 && activity.remainingMs <= 880_000);
    const fromAnotherTab = await (await api("/session/activity", idleCookie, { ageMs: 60_000 })).json();
    assert.ok(fromAnotherTab.remainingMs >= 870_000 && fromAnotherTab.remainingMs <= 880_000);
    assert.equal((await api("/session/activity", idleCookie, { ageMs: -1 })).status, 400);

    await setup.execute(
        "UPDATE `session` SET updatedAt = UTC_TIMESTAMP(3) - INTERVAL 16 MINUTE, expiresAt = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ?",
        [sessionId],
    );
    assert.equal((await api("/session", idleCookie)).status, 401);
    assert.equal((await api("/session/activity", idleCookie, { ageMs: 0 })).status, 401);
    assert.equal(await (await request("/api/auth/get-session", { cookie: idleCookie })).json(), null);

    await setup.execute("UPDATE `session` SET updatedAt = UTC_TIMESTAMP(3) - INTERVAL 16 MINUTE WHERE userId = (SELECT id FROM `user` WHERE email = ?)", [officerEmail]);
    assert.equal((await api("/session", freshOfficer)).status, 401, "An older session with a later expiry still has a 15-minute idle limit");

    const beforeDeactivation = await signIn(officerEmail, newPassword, "192.0.2.63");
    assert.equal(beforeDeactivation.status, 200);
    const previousCookie = beforeDeactivation.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    assert.equal((await api("/session", previousCookie)).status, 200);
    const pendingLink = await internalAdapter.createVerificationValue({
        identifier: "reset-password:deactivationFixture", value: oldAccount.id,
        expiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(pendingLink);
    assert.equal((await api("/users/access", admin, { email: officerEmail, operation: "deactivate" })).status, 204);
    assert.equal(await internalAdapter.findVerificationValue(pendingLink.identifier), null);
    assert.equal((await api("/session", previousCookie)).status, 401);
    assert.equal((await signIn(officerEmail, newPassword, "192.0.2.64")).status, 401);
    assert.equal((await api("/users/access", admin, { email: officerEmail, operation: "activate" })).status, 204);
    assert.equal((await api("/session", previousCookie)).status, 401);
    const renewed = await signIn(officerEmail, newPassword, "192.0.2.65");
    assert.equal(renewed.status, 200);
    const renewedCookie = renewed.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    assert.equal((await api("/session", renewedCookie)).status, 200);

    const removalShift = await (await api("/shifts/current", renewedCookie)).json();
    const removalTemplate = "Off-day checklist fixture";
    assert.equal((await api("/templates", admin, { name: removalTemplate, shift: removalShift.name })).status, 204);
    assert.equal((await api("/tasks/checklist", renewedCookie, {})).status, 204);
    const removalQuery = `date=${removalShift.date}&shift=${removalShift.name}`;
    const findTask = async (url: string) => (await (await api(url, renewedCookie)).json())
        .find((entry: { name: string }) => entry.name === removalTemplate);
    const removable = await findTask(`/tasks?${removalQuery}`);
    assert.ok(removable);
    assert.ok(await findTask(`/reports?${removalQuery}`));
    assert.equal((await setStatus(renewedCookie, removable, "In progress")).status, 204);
    const removalFields = { id: String(removable.id) };
    assert.equal((await api("/tasks/remove", "", removalFields)).status, 401);
    const removeResponse = await api("/tasks/remove", renewedCookie, removalFields);
    assert.equal((await removeResponse.json()).success, true);
    const auditRequest = removeResponse.headers.get("x-request-id");
    const { items: removalEvents }: AuditPage = await (await api("/audit-events?requestId=" + auditRequest, admin)).json();
    assert.ok(removalEvents.some(event =>
        event.action === "tasks.removed" && event.actorEmail === officerEmail && event.targetId === String(removable.id)
    ));
    assert.equal((await (await api("/tasks/remove", renewedCookie, removalFields)).json()).success, false);
    const removedStatus = await setStatus(renewedCookie, removable, "Completed");
    assert.equal(removedStatus.status, 409);
    assert.equal((await removedStatus.json()).code, "TASK_CHANGED");
    assert.equal((await api("/tasks/checklist", renewedCookie, {})).status, 204);
    assert.equal(await findTask(`/tasks?${removalQuery}`), undefined);
    assert.equal(await findTask(`/reports?${removalQuery}`), undefined);
    const retainedHistory = await (await api("/task-history", renewedCookie)).json();
    assert.ok(retainedHistory.some((entry: { taskId: number }) => entry.taskId === removable.id));

    const removalConnection = await db.getConnection();
    try {
        await handOverUnfinishedTasks(removalConnection, removalShift, { date: "2032-03-03", name: "night" });
        const [[removed]] = await setup.execute<mysql.RowDataPacket[]>(
            "SELECT DATE_FORMAT(shift_date, '%Y-%m-%d') AS date, removed_at FROM shift_tasks WHERE id = ?",
            [removable.id],
        );
        assert.equal(removed.date, removalShift.date);
        assert.ok(removed.removed_at);
        const repeatDate = "2032-03-04";
        await generateTasksForShift(removalConnection, { date: repeatDate, name: removalShift.name });
        assert.ok(await findTask(`/tasks?date=${repeatDate}&shift=${removalShift.name}`));
    } finally {
        removalConnection.release();
    }

    const monitoringName = "Quarter-hour monitoring fixture";
    const deadlineName = "Night deadline fixture";
    const lateDeadlineName = "Late deadline fixture";
    assert.equal((await api("/templates", admin, { name: monitoringName, shift: "night", recurrenceMinutes: "15" })).status, 204);
    assert.equal((await api("/templates", admin, { name: deadlineName, shift: "night", deadlineTime: "01:00" })).status, 204);
    assert.equal((await api("/templates", admin, { name: lateDeadlineName, shift: "night", deadlineTime: "01:00" })).status, 204);
    assert.equal((await api("/templates", admin, { name: "Invalid deadline fixture", shift: "morning", deadlineTime: "18:00" })).status, 400);
    assert.equal((await api("/templates", admin, { name: "Invalid interval fixture", shift: "night", recurrenceMinutes: "1" })).status, 400);
    const monitoringShift = { date: "2021-02-01", name: "night" } as const;
    const monitoringQuery = `date=${monitoringShift.date}&shift=${monitoringShift.name}`;
    const monitoringConnection = await db.getConnection();
    try {
        await generateTasksForShift(monitoringConnection, monitoringShift);
        await generateTasksForShift(monitoringConnection, monitoringShift);
        const generated = await (await api("/tasks?" + monitoringQuery, renewedCookie)).json();
        const checks = generated.filter((entry: { name: string }) => entry.name === monitoringName);
        assert.equal(checks.length, 40);
        assert.equal(checks[0].scheduledAtDhaka, "2021-02-01T22:00");
        assert.equal(checks[0].dueAtDhaka, "2021-02-01T22:15");
        assert.equal(checks.at(-1).dueAtDhaka, "2021-02-02T08:00");
        assert.equal(generated.find((entry: { name: string }) => entry.name === deadlineName).dueAtDhaka, "2021-02-02T01:00");
        const beforeTransfer = await (await api("/reports?" + monitoringQuery, renewedCookie)).json();
        assert.equal(beforeTransfer.filter((entry: { reportStatus: string }) => entry.reportStatus === "Missed").length, 40);
        await setup.execute("UPDATE shift_tasks SET status = 'Completed', started_at = '2021-02-01 16:00:00', completed_at = '2021-02-01 16:20:00' WHERE id = ?", [checks[0].id]);
        const lateDeadline = generated.find((entry: { name: string }) => entry.name === lateDeadlineName);
        await setup.execute("UPDATE shift_tasks SET status = 'Completed', started_at = '2021-02-01 18:55:00', completed_at = '2021-02-01 19:05:00' WHERE id = ?", [lateDeadline.id]);
        const lateSnapshot = await (await api("/reports/snapshot?" + monitoringQuery, renewedCookie)).json();
        assert.ok(lateSnapshot.exceptions.some((entry: { id: number; reasons: string[] }) => entry.id === checks[0].id && entry.reasons.includes("Completed late")));
        assert.ok(lateSnapshot.exceptions.some((entry: { id: number; reasons: string[] }) => entry.id === lateDeadline.id && entry.reasons.includes("Completed late")));
        const followingShift = getNextShiftKey(monitoringShift);
        await handOverUnfinishedTasks(monitoringConnection, monitoringShift, followingShift);
        const afterTransfer = await (await api("/reports?" + monitoringQuery, renewedCookie)).json();
        assert.equal(afterTransfer.filter((entry: { reportStatus: string }) => entry.reportStatus === "Missed").length, 39);
        assert.equal(afterTransfer.find((entry: { name: string }) => entry.name === deadlineName).reportStatus, "Handed over");
    } finally {
        monitoringConnection.release();
    }
    const [futureResult] = await setup.execute<mysql.ResultSetHeader>(
        "INSERT INTO shift_tasks (name, shift_date, shift_name, scheduled_at, due_at) VALUES (?, ?, ?, UTC_TIMESTAMP() + INTERVAL 1 MINUTE, UTC_TIMESTAMP() + INTERVAL 16 MINUTE)",
        ["Upcoming check fixture", removalShift.date, removalShift.name],
    );
    const upcoming = (await (await api("/tasks?" + removalQuery, renewedCookie)).json())
        .find((entry: { id: number }) => entry.id === futureResult.insertId);
    assert.equal(upcoming.isUpcoming, 1);
    const premature = await setStatus(renewedCookie, upcoming, "In progress");
    assert.equal(premature.status, 409);
    assert.equal((await premature.json()).code, "TASK_NOT_AVAILABLE");
    assert.equal((await (await api("/tasks/follow-up", renewedCookie, {
        id: String(upcoming.id), revision: String(upcoming.followUpRevision), ownerId: "", dueAtDhaka: "",
        blocked: null, blockerReason: "", blockerTicket: "",
    })).json()).success, false);

    const { getPreviousShiftKey } = await import("../lib/current-shift");
    const previousShift = getPreviousShiftKey(removalShift);
    const receiptNames = ["Receipt only fixture", "Receipt ownership fixture", "Receipt race fixture"];
    for (const name of receiptNames) {
        await setup.execute(
            "INSERT INTO shift_tasks (name, shift_date, shift_name, owner_user_id) VALUES (?, ?, ?, ?)",
            [name, previousShift.date, previousShift.name, owner.id],
        );
    }
    const receiptConnection = await db.getConnection();
    try {
        await handOverUnfinishedTasks(receiptConnection, previousShift, removalShift);
    } finally {
        receiptConnection.release();
    }
    const readReceipt = async (name: string) => (await (await api("/tasks?" + removalQuery, renewedCookie)).json())
        .find((entry: { name: string }) => entry.name === name);
    const receiptFields = (entry: { id: number; handoverId: number; followUpRevision: number }) => ({
        id: String(entry.id), handoverId: String(entry.handoverId), revision: String(entry.followUpRevision),
    });
    const receipt = await readReceipt(receiptNames[0]);
    assert.ok(receipt.handoverId);
    assert.equal(receipt.acknowledgedAtDhaka, null);
    assert.equal((await api("/handovers/acknowledge", "", receiptFields(receipt))).status, 401);
    assert.equal((await (await api("/handovers/acknowledge", renewedCookie, {
        ...receiptFields(receipt), handoverId: String(receipt.handoverId + 1),
    })).json()).success, false);
    const receiptResponse = await api("/handovers/acknowledge", renewedCookie, receiptFields(receipt));
    assert.equal((await receiptResponse.json()).success, true);
    const acknowledged = await readReceipt(receiptNames[0]);
    assert.equal(acknowledged.acknowledgedByEmail, officerEmail);
    assert.ok(acknowledged.acknowledgedAtDhaka);
    assert.equal(acknowledged.ownerId, owner.id);
    const history = await (await api("/handovers", renewedCookie)).json();
    assert.equal(history.find((entry: { id: number }) => entry.id === receipt.handoverId).acknowledgedByEmail, officerEmail);
    const { items: receiptEvents }: AuditPage = await (await api("/audit-events?requestId=" + receiptResponse.headers.get("x-request-id"), admin)).json();
    assert.ok(receiptEvents.some(event => event.action === "tasks.handover_acknowledged" && event.actorEmail === officerEmail));
    assert.equal((await (await api("/handovers/acknowledge", admin, {
        ...receiptFields(acknowledged), takeOwnership: "on",
    })).json()).success, false);
    assert.equal((await readReceipt(receiptNames[0])).acknowledgedByEmail, officerEmail);

    const ownershipReceipt = await readReceipt(receiptNames[1]);
    assert.equal((await (await api("/handovers/acknowledge", renewedCookie, {
        ...receiptFields(ownershipReceipt), revision: "0", takeOwnership: "on",
    })).json()).success, false);
    assert.equal((await (await api("/handovers/acknowledge", renewedCookie, {
        ...receiptFields(ownershipReceipt), takeOwnership: "on",
    })).json()).success, true);
    assert.equal((await readReceipt(receiptNames[1])).ownerEmail, officerEmail);

    const race = await readReceipt(receiptNames[2]);
    const results = await Promise.all([admin, renewedCookie].map(async cookie =>
        (await api("/handovers/acknowledge", cookie, receiptFields(race))).json()));
    assert.equal(results.filter(result => result.success).length, 1);
    const laterShift = getNextShiftKey(removalShift);
    const nextConnection = await db.getConnection();
    try {
        await handOverUnfinishedTasks(nextConnection, removalShift, laterShift);
    } finally {
        nextConnection.release();
    }
    const laterReceipt = (await (await api(`/tasks?date=${laterShift.date}&shift=${laterShift.name}`, renewedCookie)).json())
        .find((entry: { id: number }) => entry.id === receipt.id);
    assert.notEqual(laterReceipt.handoverId, receipt.handoverId);
    assert.equal(laterReceipt.acknowledgedAtDhaka, null);
    assert.equal((await (await api("/handovers/acknowledge", renewedCookie, receiptFields(receipt))).json()).success, false);

    const importFields = { shift: "evening", names: `${eveningNames[0]}\nBulk Z fixture\nbulk z fixture\nBulk A fixture` };
    assert.equal((await api("/templates/import/preview", renewedCookie, importFields)).status, 403);
    const importPreview = await (await api("/templates/import/preview", admin, importFields)).json();
    assert.deepEqual(importPreview.map((entry: { status: string }) => entry.status), ["existing", "new", "duplicate", "new"]);
    const accentPreview = await (await api("/templates/import/preview", admin, { ...importFields, names: "Bulk Café fixture\nBulk cafe fixture" })).json();
    assert.deepEqual(accentPreview.map((entry: { status: string }) => entry.status), ["new", "duplicate"]);
    const imported = await api("/templates/import", admin, importFields);
    assert.deepEqual(await imported.json(), { imported: 2, skipped: 2 });
    assert.deepEqual(await (await api("/templates/import", admin, importFields)).json(), { imported: 0, skipped: 4 });
    const simultaneous = await Promise.all([admin, admin].map(async cookie =>
        (await api("/templates/import", cookie, { shift: "evening", names: "Concurrent import fixture" })).json()));
    assert.equal(simultaneous.reduce((sum, item) => sum + item.imported, 0), 1);
    assert.equal((await api("/templates/import", renewedCookie, importFields)).status, 403);
    assert.equal((await api("/templates/import", admin, { ...importFields, names: "x".repeat(121) })).status, 400);
    assert.deepEqual(await (await api("/templates/import", admin, { shift: "evening", scheduleMode: "holidays", names: "Bulk Z fixture" })).json(), { imported: 1, skipped: 0 });
    const { items: importEvents }: AuditPage = await (await api("/audit-events?requestId=" + imported.headers.get("x-request-id"), admin)).json();
    assert.ok(importEvents.some(event => event.action === "templates.bulk_imported" && event.actorEmail === adminEmail));

    const regularTemplates = (await (await api("/templates", admin)).json())
        .filter((entry: { shift_name: string; scheduleMode: string }) => entry.shift_name === "evening" && entry.scheduleMode !== "holidays");
    const initialOrder = regularTemplates.map((entry: { id: number }) => entry.id);
    const zId = regularTemplates.find((entry: { name: string }) => entry.name === "Bulk Z fixture").id;
    const aId = regularTemplates.find((entry: { name: string }) => entry.name === "Bulk A fixture").id;
    const nextOrder = initialOrder.map((id: number) => id === zId ? aId : id === aId ? zId : id);
    const orderFields = { shift: "evening", checklist: "regular", originalOrder: JSON.stringify(initialOrder), orderedIds: JSON.stringify(nextOrder) };
    const orderConnection = await db.getConnection();
    try {
        await generateTasksForShift(orderConnection, { date: "2033-03-07", name: "evening" });
        assert.equal((await api("/templates/reorder", renewedCookie, orderFields)).status, 403);
        const reordered = await api("/templates/reorder", admin, orderFields);
        assert.equal((await reordered.json()).success, true);
        assert.equal((await api("/templates/reorder", admin, orderFields)).status, 409);
        const { items: reorderEvents }: AuditPage = await (await api("/audit-events?requestId=" + reordered.headers.get("x-request-id"), admin)).json();
        assert.ok(reorderEvents.some(event => event.action === "templates.reordered" && event.actorEmail === adminEmail));
        await generateTasksForShift(orderConnection, { date: "2033-03-08", name: "evening" });
        const bulkOrder = async (date: string) => (await (await api(`/tasks?date=${date}&shift=evening`, renewedCookie)).json())
            .filter((entry: { name: string }) => ["Bulk A fixture", "Bulk Z fixture"].includes(entry.name))
            .map((entry: { name: string }) => entry.name);
        assert.deepEqual(await bulkOrder("2033-03-07"), ["Bulk Z fixture", "Bulk A fixture"]);
        assert.deepEqual(await bulkOrder("2033-03-08"), ["Bulk A fixture", "Bulk Z fixture"]);
    } finally {
        orderConnection.release();
    }

    // Seed the workbook lists after testing the general schedule APIs.
    assert.equal((await api("/templates", admin, { name: "Check EOD Date carefully", shift: "morning" })).status, 204);
    await setup.query(holidaySeed);
    const [seeded] = await setup.execute<mysql.RowDataPacket[]>(
        `SELECT name, shift_name FROM task_templates WHERE schedule_mode = 'holidays'
         AND name NOT IN ('Holiday-only checklist fixture', 'Bulk Z fixture') ORDER BY id`,
    );
    assert.equal(seeded.filter(entry => entry.shift_name === "morning").length, 19);
    assert.equal(seeded.filter(entry => entry.shift_name === "evening").length, 11);
    assert.equal(seeded.filter(entry => entry.shift_name === "night").length, 0);
    const [matchingTemplates] = await setup.execute<mysql.RowDataPacket[]>(
        "SELECT schedule_mode, skip_holidays FROM task_templates WHERE name = 'Check EOD Date carefully' AND shift_name = 'morning' ORDER BY holiday_only",
    );
    assert.equal(matchingTemplates.length, 2);
    assert.equal(matchingTemplates[0].skip_holidays, 1);
    assert.equal(matchingTemplates[1].schedule_mode, "holidays");
    const holidayConnection = await db.getConnection();
    try {
        for (const date of ["2032-03-12", "2032-03-19", "2032-03-20", "2032-03-21"]) {
            for (const name of ["morning", "evening"] as const) {
                await generateTasksForShift(holidayConnection, { date, name });
            }
        }
        const holidayTasks = async (date: string, name: string) => (await (await api(`/tasks?date=${date}&shift=${name}`, renewedCookie)).json());
        const thirdFriday = await holidayTasks("2032-03-19", "morning");
        const saturday = await holidayTasks("2032-03-20", "morning");
        const sunday = await holidayTasks("2032-03-21", "morning");
        const secondFriday = await holidayTasks("2032-03-12", "morning");
        const namesOf = (tasks: { name: string }[]) => [...new Set(tasks.map(task => task.name))];
        assert.ok(namesOf(thirdFriday).includes("Data Center water leakage check - every third Friday of the month"));
        assert.ok(!namesOf(secondFriday).includes("Data Center water leakage check - every third Friday of the month"));
        assert.ok(!namesOf(saturday).includes("Data Center water leakage check - every third Friday of the month"));
        assert.ok(namesOf(saturday).some(name => name.startsWith("Generate Auto BO")));
        assert.ok(!namesOf(thirdFriday).some(name => name.startsWith("Generate Auto BO")));
        assert.ok(namesOf(thirdFriday).some(name => name.startsWith("Download daily all BO")));
        assert.ok(!namesOf(saturday).some(name => name.startsWith("Download daily all BO")));
        assert.ok(!namesOf(thirdFriday).includes(schedules[0].name));
        assert.equal(sunday.filter((entry: { name: string }) => entry.name === "Check EOD Date carefully").length, 1);
        assert.equal(thirdFriday.filter((entry: { name: string }) => entry.name === "Check EOD Date carefully").length, 1);
        assert.ok(!namesOf(sunday).includes("Data Center water leakage check - every third Friday of the month"));
        const network = thirdFriday.filter((entry: { name: string }) => entry.name === "Check network monitoring (Whatsup Gold) and DR cam Recording");
        assert.deepEqual(network.map((entry: { dueAtDhaka: string }) => entry.dueAtDhaka),
            ["2032-03-19T09:00", "2032-03-19T11:00", "2032-03-19T13:00", "2032-03-19T15:00"]);
        const eveningFriday = await holidayTasks("2032-03-19", "evening");
        const eveningSaturday = await holidayTasks("2032-03-20", "evening");
        assert.ok(namesOf(eveningFriday).includes("Refresh Weekly BO reports for Dealing Room on Friday"));
        assert.ok(!namesOf(eveningSaturday).includes("Refresh Weekly BO reports for Dealing Room on Friday"));
        assert.equal(eveningSaturday.filter((entry: { name: string }) => entry.name === "SMS Monitoring").length, 28);
        assert.ok(!namesOf(eveningSaturday).includes(eveningNames[0]));
        assert.equal((await api("/templates/holidays", admin, { date: "2032-03-22", name: "Special holiday fixture" })).status, 204);
        await generateTasksForShift(holidayConnection, { date: "2032-03-22", name: "morning" });
        const extraHoliday = await holidayTasks("2032-03-22", "morning");
        assert.ok(namesOf(extraHoliday).includes("Check EOD Date carefully"));
        assert.ok(!namesOf(extraHoliday).some(name => name.startsWith("Generate Auto BO")));
    } finally {
        holidayConnection.release();
    }
});
