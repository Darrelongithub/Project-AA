/** Independent operator tool. No subscription charges, refunds or model dispatch. */
import { readFileSync } from "node:fs";
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { usageHealth } from "../ops/credit-health";
import { grantPilotCredits, requireOperator, resolveCreditHold, runCreditSweep } from "../billing/credit-maintenance";
import { topupContext } from "../billing/topup-checkout";
import { pinCreditTerms } from "../billing/credit-terms";

async function main() {
  const [command = "inspect", path, apply] = process.argv.slice(2);
  const db = openDb(loadConfig().dbPath);
  try {
    if (command === "inspect") {
      const holds = db.prepare(`SELECT o.organization_id,o.operation_id,o.status,b.currency,b.reserved_cost_minor,b.reserved_at
        FROM ai_operations o JOIN ai_provider_budget_reservations b ON b.operation_id=o.operation_id
        WHERE b.status IN ('active','unknown') ORDER BY b.id LIMIT 100`).all();
      const orders = db.prepare(`SELECT o.id,o.organization_id,o.status,c.error_code,c.next_check_at,c.attempts FROM ai_topup_orders o
        JOIN ai_topup_checks c ON c.order_id=o.id WHERE c.error_code IS NOT NULL OR o.status='pending' ORDER BY o.id LIMIT 100`).all();
      return { health: usageHealth(db), holds, orders };
    }
    if (process.env.RESTORE_DRILL === "1") throw new Error("restore drill");
    if (command === "sweep" && path === "--apply") return await runCreditSweep(db);
    if (!path || apply !== "--apply") throw new Error("explicit apply required");
    const input = JSON.parse(readFileSync(path, "utf8"));
    if (command === "grant") return grantPilotCredits(db, input);
    if (command === "resolve") return { applied: resolveCreditHold(db, input) };
    if (command === "product") {
      const context = topupContext(db);
      if (!context?.sales || input.ownerApproved !== true || typeof input.label !== "string") throw new Error("product gate blocked");
      requireOperator(db, input.approvedByStaffId);
      pinCreditTerms(db, context.terms);
      return { productId: context.service.createProductVersion(input).id };
    }
    throw new Error("unknown command");
  } finally { db.close(); }
}
main().then(result => console.log(JSON.stringify(result, null, 2))).catch(() => {
  console.error("AI credit operation refused or failed. Check approvals and inputs; see docs/AI-USAGE-CONTRACT.md.");
  process.exitCode = 1;
});
