import type { Request } from "express";
import type { RowDataPacket } from "mysql2/promise";
import { appendAuditEvent, auditCategories, auditOutcomes, auditUser } from "../lib/audit";
import { db } from "../lib/db";
import type { OperatorAccess } from "../lib/permissions";
import { RequestError } from "../lib/request-error";

const pageSize = 50;

interface AuditRow extends RowDataPacket {
    id: string;
    occurredAt: Date;
    requestId: string;
    action: string;
    outcome: typeof auditOutcomes[number];
    actorType: "user" | "system" | "anonymous";
    actorId: string | null;
    actorEmail: string | null;
    actorRole: "admin" | "operator" | null;
    actorService: string | null;
    targetType: string;
    targetId: string | null;
    details: Record<string, string | number | boolean | null>;
}

function queryText(query: Request["query"], key: string, maxLength: number) {
    const value = query[key];
    if (value === undefined) return "";
    if (typeof value !== "string" || value.length > maxLength) {
        throw new RequestError(400, "Invalid audit log filter.");
    }
    return value.trim();
}

function dhakaMidnight(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0, 4)) < 1001 || Number(value.slice(0, 4)) > 9998) {
        throw new RequestError(400, "Enter a valid audit log date.");
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        throw new RequestError(400, "Enter a valid audit log date.");
    }
    return parsed.getTime() - 6 * 3_600_000;
}

export async function getAuditEvents(request: Request, access: OperatorAccess) {
    const category = queryText(request.query, "category", 20);
    const outcome = queryText(request.query, "outcome", 10);
    const actor = queryText(request.query, "actor", 254).toLowerCase();
    const requestId = queryText(request.query, "requestId", 36).toLowerCase();
    const before = queryText(request.query, "before", 20);
    const from = queryText(request.query, "from", 10);
    const to = queryText(request.query, "to", 10);
    if (
        (category && !auditCategories.some(value => value === category)) ||
        (outcome && !auditOutcomes.some(value => value === outcome)) ||
        (requestId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) ||
        (before && (!/^[1-9]\d{0,19}$/.test(before) || BigInt(before) > 18_446_744_073_709_551_615n)) ||
        (from && to && from > to)
    ) {
        throw new RequestError(400, "Invalid audit log filter.");
    }

    const conditions: string[] = [];
    const values: (string | Date)[] = [];
    function filter(condition: string, value: string | Date) {
        conditions.push(condition);
        values.push(value);
    }

    if (category) filter("category = ?", category);
    if (outcome) filter("outcome = ?", outcome);
    if (actor) filter("actor_email = ?", actor);
    if (requestId) filter("request_id = ?", requestId);
    if (before) filter("id < CAST(? AS UNSIGNED)", before);
    if (from) filter("occurred_at >= ?", new Date(dhakaMidnight(from)));
    if (to) filter("occurred_at < ?", new Date(dhakaMidnight(to) + 86_400_000));

    const [rows] = await db.execute<AuditRow[]>(
        `SELECT CAST(id AS CHAR) AS id, occurred_at AS occurredAt, request_id AS requestId,
                action, outcome, actor_type AS actorType, actor_id AS actorId,
                actor_email AS actorEmail, actor_role AS actorRole, actor_service AS actorService,
                target_type AS targetType, target_id AS targetId, details
         FROM audit_events
         ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
         ORDER BY audit_events.id DESC LIMIT ${pageSize + 1}`,
        values,
    );
    await appendAuditEvent(db, { action: "audit.viewed", actor: auditUser(access), target: { type: "audit_log" } });

    const items = rows.slice(0, pageSize);
    return { items, nextBefore: rows.length > pageSize ? items.at(-1)?.id ?? null : null };
}
