import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth, getCurrentAdapter } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { appendObservedAuditEvent } from "./audit";
import { auditAccountEvent } from "./auth-audit";
import { sendEmail } from "./mailer";
import { db } from "./db";
import { getApprovedAccess, hasApprovedUserId } from "./access-list";
import { sessionIdleSeconds } from "./session-idle";
import { consumeAuthQuota } from "./auth-quota";

const fifteenMinutes = 15 * 60_000;
const oneDay = 24 * 60 * 60_000;
const resetIdentifierPrefix = "reset-password:";

type PasswordEmailStatus = "sent" | "throttled" | "inactive" | "failed";
// Better Auth keeps its public response generic even when sending fails.
const invitationDelivery = new AsyncLocalStorage<InvitationDelivery>();

type InvitationDelivery = { status: PasswordEmailStatus };
type PasswordEmail = { user: { email: string; emailVerified: boolean }; url: string; token: string };

async function deliverPasswordEmail({ user, url, token }: PasswordEmail, invitation?: InvitationDelivery) {
    const approved = await getApprovedAccess(user.email);
    if (!approved) {
        if (invitation) invitation.status = "inactive";
        return;
    }

    const scope = invitation ? "invitation-email" : "recovery-email";
    if (
        !await consumeAuthQuota(scope, approved.email, 1, fifteenMinutes) ||
        !await consumeAuthQuota(`${scope}-total`, "all-recipients", 100, oneDay)
    ) {
        if (invitation) invitation.status = "throttled";
        return;
    }

    if (invitation) {
        // Better Auth's password-reset endpoint consumes this one-time credential.
        const { internalAdapter } = await auth.$context;
        const updated = await internalAdapter.updateVerificationByIdentifier(resetIdentifierPrefix + token, {
            expiresAt: new Date(Date.now() + oneDay),
        });
        if (!updated) return;
    }

    const delivery = await sendEmail({
        recipients: [approved.email],
        subject: user.emailVerified
            ? "Reset your EOD Task Management password"
            : "Set your EOD Task Management password",
        body: [
            "Use this link to set or reset your EOD Task Management password:", url,
            "If you did not expect this email, ignore it.",
        ].join("\n\n"),
    });
    if (!delivery.accepted.length || delivery.rejected.length) {
        throw new Error("SMTP did not accept the password email.");
    }
    if (invitation) invitation.status = "sent";
}

export const auth = betterAuth({
    database: db,
    session: { disableSessionRefresh: true },
    databaseHooks: {
        session: {
            create: {
                async before(session) {
                    if (!await hasApprovedUserId(session.userId)) {
                        throw new APIError("UNAUTHORIZED", { message: "Invalid email or password." });
                    }
                    const expiresAt = new Date(session.updatedAt.getTime() + sessionIdleSeconds * 1000);
                    return { data: { ...session, expiresAt } };
                },
                async after(session) {
                    await auditAccountEvent("auth.sign_in", session.userId);
                },
            },
            delete: {
                async after(session, context) {
                    const reason = context?.path === "/sign-out" ? "user_sign_out"
                        : context?.path === "/reset-password" ? "password_reset" : "expired_or_revoked";
                    await auditAccountEvent("auth.session_ended", session.userId, reason);
                },
            },
        },
        verification: {
            create: {
                async before(verification) {
                    if (verification.identifier.startsWith(resetIdentifierPrefix)
                        && !await hasApprovedUserId(verification.value)) return false;
                },
            },
            delete: {
                async before(verification, context) {
                    if (context?.path !== "/reset-password"
                        || !verification.identifier.startsWith(resetIdentifierPrefix)
                        || verification.expiresAt.getTime() <= Date.now()) return;
                    const token = context.body?.token || context.query?.token;
                    if (typeof token !== "string" || verification.identifier !== resetIdentifierPrefix + token) {
                        return false;
                    }
                    // Join Better Auth's credential transaction so a failed reset keeps its links.
                    const adapter = await getCurrentAdapter(context.context.adapter);
                    await adapter.deleteMany({
                        model: "verification",
                        where: [
                            { field: "value", value: verification.value },
                            { field: "identifier", operator: "starts_with", value: resetIdentifierPrefix },
                            { field: "id", operator: "ne", value: verification.id },
                        ],
                    });
                },
            },
        },
    },
    rateLimit: { enabled: true, storage: "database", modelName: "auth_rate_limit" },
    advanced: { ipAddress: { ipAddressHeaders: ["x-eod-client-ip"] } },
    disabledPaths: ["/sign-up/email", "/verify-email", "/send-verification-email"],

    emailVerification: {
        sendOnSignUp: false,
        sendOnSignIn: false,
    },

    hooks: {
        before: createAuthMiddleware(async (context) => {
            if (context.path === "/request-password-reset") {
                return { context: { body: { ...context.body, redirectTo: "/reset-password" } } };
            }
            if (context.path !== "/sign-in/email" || typeof context.body?.email !== "string") return;

            const ip = context.headers?.get("x-eod-client-ip");
            if (!ip) return;
            const approved = await getApprovedAccess(context.body.email);
            if (!approved) return;
            if (!await consumeAuthQuota("signin-source", JSON.stringify([approved.email, ip]), 10, fifteenMinutes)) {
                await appendObservedAuditEvent({
                    action: "auth.sign_in", actor: { type: "anonymous" }, outcome: "denied",
                    target: { type: "account", id: approved.email }, details: { reason: "source_rate_limit" },
                });
                throw new APIError("TOO_MANY_REQUESTS", { message: "Too many sign-in attempts. Try again later." });
            }
        }),
        after: createAuthMiddleware(async context => {
            const result = context.context.returned;
            if (context.path !== "/sign-in/email" || !(result instanceof APIError) ||
                ![401, 403].includes(result.statusCode) || typeof context.body?.email !== "string") return;

            const approved = await getApprovedAccess(context.body.email);
            if (approved) {
                await appendObservedAuditEvent({
                    action: "auth.sign_in", actor: { type: "anonymous" }, outcome: "denied",
                    target: { type: "account", id: approved.email },
                    details: { reason: result.statusCode === 403 ? "verification_required" : "invalid_credentials" },
                });
            }
        }),
    },

    emailAndPassword: {
        enabled: true,
        disableSignUp: true,
        requireEmailVerification: true,
        autoSignIn: false,
        minPasswordLength: 12,
        maxPasswordLength: 128,
        revokeSessionsOnPasswordReset: true,
        resetPasswordTokenExpiresIn: 3600,
        async sendResetPassword(payload) {
            const invitation = invitationDelivery.getStore();
            const delivery = deliverPasswordEmail(payload, invitation).catch((error: unknown) => {
                console.error("Password email delivery failed:", error instanceof Error ? error.message : "unknown error");
            });

            // Admin actions need a delivery result. Public recovery never waits for SMTP.
            if (invitation) await delivery;
        },
        async onPasswordReset({ user }) {
            if (!user.emailVerified && await getApprovedAccess(user.email)) {
                const context = await auth.$context;
                await context.internalAdapter.updateUser(user.id, { emailVerified: true });
            }
            await auditAccountEvent(user.emailVerified ? "auth.password_reset" : "auth.password_set", user.id);
        },
    },
});

export async function sendInvitationLink(email: string) {
    const delivery: InvitationDelivery = { status: "failed" };
    await invitationDelivery.run(delivery, () => auth.api.requestPasswordReset({
        body: { email, redirectTo: "/reset-password" },
    }));
    return delivery.status;
}
