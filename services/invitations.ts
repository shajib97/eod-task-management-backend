import { appendObservedAuditEvent, type AuditActor } from "../lib/audit";
import { auth, sendInvitationLink } from "../lib/auth";
import { getApprovedAccess } from "../lib/access-list";

async function deliverInvitation(email: string) {
    const approved = await getApprovedAccess(email);
    if (!approved) return { invitation: "inactive" } as const;

    try {
        const { internalAdapter } = await auth.$context;
        let account = await internalAdapter.findUserByEmail(approved.email);
        if (!account) {
            try {
                await internalAdapter.createUser({
                    email: approved.email,
                    name: approved.email,
                    emailVerified: false,
                }, { method: "email-password" });
            } catch (error) {
                // A concurrent resend may have provisioned the same email.
                account = await internalAdapter.findUserByEmail(approved.email);
                if (!account) throw error;
            }
        }
        if (account?.user.emailVerified) return { invitation: "already-active" } as const;

        return { invitation: await sendInvitationLink(approved.email) };
    } catch (error) {
        console.error("Invitation could not be sent:", error instanceof Error ? error.message : "unknown error");
        return { invitation: "failed" } as const;
    }
}

export async function inviteApprovedUser(email: string, actor: AuditActor = { type: "system", service: "invitation-cli" }) {
    const result = await deliverInvitation(email);
    await appendObservedAuditEvent({
        action: "access.invitation", actor,
        outcome: result.invitation === "sent" ? "success" : result.invitation === "failed" ? "failure" : "denied",
        target: { type: "approval", id: result.invitation !== "inactive" ? email.trim().toLowerCase() : undefined },
        details: { invitation: result.invitation },
    });
    return result;
}
