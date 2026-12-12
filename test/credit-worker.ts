import Database from "better-sqlite3";
import { AiCreditLedger, InsufficientCreditsError } from "../src/ai/credits";

// A separate process/SQLite connection, not Promise.all around sync ledger calls.
const [file, operationId, org] = process.argv.slice(2);
const db = new Database(file, { fileMustExist: true });
const ledger = new AiCreditLedger(db, { approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES" });
process.send!("ready");
process.once("message", () => {
  try {
    ledger.reserve({ organizationId: Number(org), operationId, credits: 3, currency: "KES", businessKey: operationId,
      expiresAt: new Date(Date.now() + 60_000) });
    process.send!("reserved");
  } catch (error) {
    if (!(error instanceof InsufficientCreditsError)) throw error;
    process.send!("blocked");
  } finally { db.close(); process.disconnect(); }
});
