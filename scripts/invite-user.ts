import { db } from "../lib/db";
import { inviteApprovedUser } from "../services/invitations";

async function main() {
    const email = process.argv[2];
    if (!email) throw new Error("Pass the approved work email as an argument.");

    const { invitation } = await inviteApprovedUser(email);
    if (invitation !== "sent") throw new Error(`Invitation status: ${invitation}`);
    console.log("The mail server accepted the set-password link.");
}

main()
    .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : "Invitation failed.");
        process.exitCode = 1;
    })
    .finally(() => db.end());
