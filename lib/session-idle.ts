export const sessionIdleSeconds = 15 * 60;

export function sessionIdleDeadline(session: { expiresAt: Date; updatedAt: Date }) {
    return Math.min(session.expiresAt.getTime(), session.updatedAt.getTime() + sessionIdleSeconds * 1000);
}
