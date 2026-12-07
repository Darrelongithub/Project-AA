import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { runBillingSweep } from "../billing/service";
import { log } from "../util/log";

async function main(): Promise<void> {
  if (!process.env.PAYSTACK_SECRET_KEY || !process.env.BILLING_ENCRYPTION_KEY) {
    throw new Error("Set PAYSTACK_SECRET_KEY and BILLING_ENCRYPTION_KEY before running billing reconciliation.");
  }
  const config = loadConfig();
  const db = openDb(config.dbPath);
  try {
    await runBillingSweep(new Repo(db));
    log("billing reconciliation complete");
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  log(`billing reconciliation failed: ${error instanceof Error ? error.name : "unknown error"}`, "error");
  process.exitCode = 1;
});
