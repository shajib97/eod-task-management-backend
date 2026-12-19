import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import type { PoolConnection } from "mysql2/promise";
import { db } from "./db";

export const auditCategories = ["auth", "access", "tasks", "templates", "reports", "settings", "audit"] as const;
export const auditOutcomes = ["success", "denied", "failure", "started", "uncertain"] as const;

type AuditAction =
    | "auth.sign_in" | "auth.session_ended" | "auth.password_set" | "auth.password_reset"
    | "access.approved" | "access.activated" | "access.deactivated" | "access.removed"
    | "access.invitation" | "access.admin_denied"
    | "tasks.created" | "tasks.removed" | "tasks.status_changed" | "tasks.notes_changed" | "tasks.follow_up_changed" | "tasks.checklist_generated" | "tasks.handed_over"
    | "tasks.handover_acknowledged"
    | "templates.created" | "templates.renamed" | "templates.status_changed" | "templates.schedule_changed"
    | "templates.holiday_saved" | "templates.holiday_removed"
    | "templates.bulk_imported" | "templates.reordered"
    | "reports.queued" | "reports.delivery" | "reports.reviewed"
    | "settings.report_email_changed" | "audit.viewed";

type Role = "admin" | "operator";

export type AuditActor =
    | { type: "user"; id: string; email: string; role: Role | null }
    | { type: "system"; service: "shift-worker" | "report-worker" | "invitation-cli" }
    | { type: "anonymous" };

export function auditUser(access: { user: { id: string; email: string }; role: Role | null }): AuditActor {
    return { type: "user", id: access.user.id, email: access.user.email, role: access.role };
}

type AuditOutcome = typeof auditOutcomes[number];
type AuditEvent = {
    action: AuditAction;
    actor: AuditActor;
    target: { type: "account" | "approval" | "route" | "task" | "shift" | "template" | "holiday" | "report" | "settings" | "audit_log"; id?: string | number };
    outcome?: AuditOutcome;
    details?: Record<string, string | number | boolean | null>;
};

const requestId = new AsyncLocalStorage<string>();

export function withAuditContext<T>(work: () => T): T {
    return requestId.getStore() ? work() : requestId.run(randomUUID(), work);
}

export const auditRequestContext: RequestHandler = (_request, response, next) => {
    const id = randomUUID();
    response.set("X-Request-ID", id);
    requestId.run(id, next);
};

export async function appendAuditEvent(connection: Pick<PoolConnection, "execute">, event: AuditEvent) {
    const { actor, action, target, outcome = "success" } = event;
    await connection.execute(
        `INSERT INTO audit_events (
            request_id, category, action, outcome, actor_type, actor_id, actor_email,
            actor_role, actor_service, target_type, target_id, details
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            requestId.getStore() ?? randomUUID(), action.split(".")[0], action, outcome, actor.type,
            actor.type === "user" ? actor.id : null,
            actor.type === "user" ? actor.email : null,
            actor.type === "user" ? actor.role : null,
            actor.type === "system" ? actor.service : null,
            target.type, target.id === undefined ? null : String(target.id), JSON.stringify(event.details ?? {}),
        ],
    );
}

// For events owned by an external library or an already-completed side effect.
// Avoid exposing credentials or request payloads in the fallback operational log.
export async function appendObservedAuditEvent(event: AuditEvent) {
    try {
        await appendAuditEvent(db, event);
    } catch (error) {
        console.error("Audit insert failed", {
            requestId: requestId.getStore(),
            action: event.action,
            code: error instanceof Error && "code" in error ? error.code : "UNKNOWN",
        });
    }
}
