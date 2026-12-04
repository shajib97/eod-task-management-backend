import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import nodemailer from "nodemailer";

type AuditPage = Awaited<ReturnType<typeof import("../services/audit-events").getAuditEvents>>;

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
    for (const path of ["better-auth-schema.sql", "schema/001-workspace.sql", "schema/002-auth-rate-limit.sql", "schema/003-audit-events.sql"]) {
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
    const delivered: { text: string; to: string[] }[] = [];
    const recovery = new EventEmitter();
    const recoveryStarted = once(recovery, "started");
    const releaseRecovery = once(recovery, "release");
    const recoveryFinished = once(recovery, "finished");
    t.after(() => { recovery.emit("release"); });
    t.mock.method(nodemailer, "createTransport", () => ({
        close() {},
        async sendMail(mail: { text: string; to: string[] }) {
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
    assert.equal((await api("/tasks", officer, { name: "Audit task" })).status, 204);
    const [task] = await (await api(`/tasks?date=${shift.date}&shift=${shift.name}`, officer)).json();
    assert.equal((await api("/tasks/status", officer, { id: String(task.id), status: "Completed" })).status, 204);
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
        assert.equal((await (await api("/reports/send", officer, report)).json()).status, "sent");
    } finally {
        await setup.query("SELECT RELEASE_LOCK(?)", [workerLock]);
    }
    assert.equal((await (await api("/reports/send", officer, report)).json()).status, "already-sent");
    assert.match(delivered.at(-1)?.text ?? "", /Submitted by: officer@example\.test/);

    const scheduled = { date: "2020-01-02", name: "night" } as const;
    const { queueShiftReport } = await import("../lib/queue-shift-report");
    const { deliverShiftReports } = await import("../lib/deliver-shift-reports");
    assert.deepEqual(await queueShiftReport(scheduled, []), { queued: true });
    assert.deepEqual(await queueShiftReport(scheduled, []), { queued: false });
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

    const queued = { date: "2020-01-03", name: "night" } as const;
    assert.deepEqual(await queueShiftReport(queued, []), { queued: true });
    await api("/settings/email", admin, { recipientEmails: "updated@example.test", automaticReports: "off" });
    const manualQueued = { date: queued.date, shift: queued.name };
    assert.equal((await (await api("/reports/send", officer, manualQueued)).json()).status, "sent");
    assert.deepEqual(delivered.at(-1)?.to, ["reports@example.test"]);
    const delivery = await (await api(`/reports/delivery?date=${queued.date}&shift=${queued.name}`, officer)).json();
    assert.equal(delivery.deliveryStatus, "Sent");
    assert.equal(delivery.requestedByEmail, officerEmail);
    assert.equal(delivery.reportBody, delivered.at(-1)?.text);
    assert.equal((await (await api("/reports/send", officer, manualQueued)).json()).status, "already-sent");

    const workerReport = { date: "2020-01-04", name: "night" } as const;
    assert.equal((await api("/settings/email", admin, { recipientEmails: "updated@example.test", automaticReports: "on" })).status, 200);
    assert.deepEqual(await queueShiftReport(workerReport, []), { queued: true });
    await deliverShiftReports();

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
    assert.ok(reportEvents.some(event => event.action === "reports.delivery" && event.outcome === "success" && event.actorEmail === officerEmail));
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
});
