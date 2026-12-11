import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { evaluateReadiness, formatReadinessReport } from "../ops/readiness";

const cfg = loadConfig();
let db: ReturnType<typeof openDb> | undefined;
try {
  db = openDb(cfg.dbPath);
  const report = evaluateReadiness({ db, env: process.env });
  console.log(formatReadinessReport(report));
  process.exitCode = report.exitCode;
} catch {
  // Do not print paths, SQL, environment values or exception messages. The
  // readiness output is intended for private operator logs, but still safe to
  // forward to a monitoring system.
  console.log("FAIL database_writable — database could not be opened for the readiness probe.");
  console.log("FAIL migrations_current — required migrations could not be verified.");
  console.log("FAIL overall — readiness checks could not complete.");
  process.exitCode = 1;
} finally {
  try { db?.close(); } catch { /* no sensitive detail in CLI output */ }
}
