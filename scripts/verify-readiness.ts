import { checkDatabaseReadiness } from "../lib/database-readiness";

const result = await checkDatabaseReadiness();
if (result.ready) {
    console.log("PASS Database connectivity and required schema.");
} else {
    for (const issue of result.issues) console.error("FAIL", issue);
    process.exitCode = 1;
}
