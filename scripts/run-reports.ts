import { db } from "../lib/db";
import { getDatabaseReadiness } from "../lib/database-readiness";
import { deliverShiftReports } from "../lib/deliver-shift-reports";
import { prepareScheduledReports } from "../lib/queue-shift-report";

async function main() {
    if (!(await getDatabaseReadiness()).ready) throw new Error("Database is not ready.");
    const { queued, existing, failed } = await prepareScheduledReports();
    console.log(`Shift reports: ${queued} queued, ${existing} already saved, ${failed} need review.`);
    if (failed) process.exitCode = 1;

    if (process.argv.includes("--send")) {
        await deliverShiftReports();
    } else {
        console.log("Preparation only. No emails sent.");
    }
}

main()
    .catch(error => {
        console.error("Report job failed:", error instanceof Error ? error.message : "Unknown error");
        process.exitCode = 1;
    })
    .finally(() => db.end());
