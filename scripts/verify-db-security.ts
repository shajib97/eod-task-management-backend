import { db } from "../lib/db";

async function verifyCheck(label: string, sql: string, expectDenied = false) {
    try {
        await db.query(sql);
        console.log(`${expectDenied ? "FAIL" : "PASS"} ${label}`);
        return !expectDenied;
    } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : "UNKNOWN";
        const denied = code === "ER_TABLEACCESS_DENIED_ERROR" || code === "ER_COLUMNACCESS_DENIED_ERROR";
        const passed = expectDenied && denied;
        console.log(`${passed ? "PASS" : "FAIL"} ${label} (${code})`);
        return passed;
    }
}

async function main() {
    const checks = [
        await verifyCheck("Session revocation migration", "SELECT sessions_valid_after FROM allowed_emails LIMIT 0"),
        await verifyCheck("Audit log can be read", "SELECT id FROM audit_events LIMIT 0"),
        await verifyCheck(
            "Audit entries can be appended",
            `EXPLAIN INSERT INTO audit_events (request_id, category, action, outcome, actor_type, target_type, details)
             VALUES ('00000000-0000-0000-0000-000000000000', 'audit', 'audit.viewed', 'success', 'system', 'audit_log', JSON_OBJECT())`,
        ),
        await verifyCheck("Audit entries are protected from updates", "EXPLAIN UPDATE audit_events SET action = '' WHERE id = 0", true),
        await verifyCheck("Audit entries are protected from deletes", "EXPLAIN DELETE FROM audit_events WHERE id = 0", true),
    ];
    if (checks.includes(false)) process.exitCode = 1;
}

main().finally(() => db.end());
