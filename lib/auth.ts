import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { sendEmail } from "./mailer";
import { db } from "./db";
import { getApprovedAccess } from "./access-list";
import { consumeAuthQuota } from "./auth-quota";

const fifteenMinutes = 15 * 60_000;
const oneDay = 24 * 60 * 60_000;

type PasswordEmailStatus = "sent" | "throttled" | "inactive" | "failed";
// Better Auth keeps its public response generic even when sending fails.
const invitationDelivery = new AsyncLocalStorage<{ status: PasswordEmailStatus }>();

export const auth = betterAuth({
    database: db,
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

            const approved = await getApprovedAccess(context.body.email);
            if (!approved) return;
            if (!await consumeAuthQuota("signin", approved.email, 10, fifteenMinutes)) {
                throw new APIError("TOO_MANY_REQUESTS", { message: "Too many sign-in attempts. Try again later." });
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
        async sendResetPassword({ user, url }) {
            const invitation = invitationDelivery.getStore();
            const approved = await getApprovedAccess(user.email);
            if (!approved) {
                if (invitation) invitation.status = "inactive";
                return;
            }

            if (
                !await consumeAuthQuota("password-email", approved.email, 1, fifteenMinutes) ||
                !await consumeAuthQuota("password-email-total", "all-recipients", 100, oneDay)
            ) {
                // Public recovery keeps the same response for known, unknown, and throttled addresses.
                if (invitation) invitation.status = "throttled";
                return;
            }

            try {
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
            } catch (error) {
                console.error("Password email delivery failed:", error instanceof Error ? error.message : "unknown error");
            }
        },
        async onPasswordReset({ user }) {
            if (!user.emailVerified && await getApprovedAccess(user.email)) {
                const context = await auth.$context;
                await context.internalAdapter.updateUser(user.id, { emailVerified: true });
            }
        },
    },
});

export async function sendInvitationLink(email: string) {
    const delivery: { status: PasswordEmailStatus } = { status: "failed" };
    await invitationDelivery.run(delivery, () => auth.api.requestPasswordReset({
        body: { email, redirectTo: "/reset-password" },
    }));
    return delivery.status;
}
