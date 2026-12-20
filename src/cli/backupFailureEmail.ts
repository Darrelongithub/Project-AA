/**
 * Standalone sender started by systemd's OnFailure= for ars-backup.service.
 *
 * It accepts no command-line arguments: configuration comes only from the
 * unit's environment (credential and suppression-state paths outside the app
 * tree). This process is separate from the backup unit, so its result never
 * replaces the backup failure. Delivery outcomes are logged by coarse
 * category only; credentials and raw provider errors are never printed.
 */
import { spawnSync } from "node:child_process";
import { log, logField } from "../util/log";
import {
  DEFAULT_BACKUP_ALERT_SERVICE_UNIT,
  sendBackupFailureEmail,
  type BackupFailureIncident,
} from "../ops/backupFailureEmail";

function safeUnit(): string {
  const configured = (process.env.BACKUP_ALERT_SERVICE_UNIT ?? DEFAULT_BACKUP_ALERT_SERVICE_UNIT).trim();
  return /^[A-Za-z0-9_.@:-]{1,128}$/.test(configured) ? configured : DEFAULT_BACKUP_ALERT_SERVICE_UNIT;
}

function systemdIncident(unit: string): BackupFailureIncident {
  const incident: BackupFailureIncident = { unit };
  try {
    const result = spawnSync(
      "systemctl",
      ["show", unit, "--no-pager", "--property=Result,ExecMainStatus,InvocationID"],
      { encoding: "utf8", timeout: 3_000, maxBuffer: 16 * 1024 },
    );
    if (result.status !== 0 || typeof result.stdout !== "string") return incident;
    for (const line of result.stdout.split(/\r?\n/)) {
      const separator = line.indexOf("=");
      if (separator <= 0) continue;
      const key = line.slice(0, separator);
      const value = line.slice(separator + 1).trim();
      if (key === "Result" && value) incident.result = value;
      if (key === "InvocationID" && value) incident.invocationId = value;
      if (key === "ExecMainStatus" && /^\d+$/.test(value)) incident.exitStatus = Number(value);
    }
  } catch {
    // The fixed safe alert text is still useful if systemctl is unavailable.
  }
  return incident;
}

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    log("backup failure email sender accepts no command-line arguments", "error");
    process.exitCode = 2;
    return;
  }

  const result = await sendBackupFailureEmail(systemdIncident(safeUnit()));
  if (result.delivered) {
    log(`backup failure email delivered attempts=${result.attempts}`, "info");
    return;
  }
  if (result.suppressed) {
    log(`backup failure email suppressed reason=${logField(result.reason, 64)}`, "warn");
    return;
  }
  if (result.reason === "dry_run") {
    log("backup failure email dry run: configuration and suppression checks passed; no email sent", "info");
    return;
  }
  log(
    `backup failure email not delivered reason=${logField(result.reason, 64)} attempts=${result.attempts}${result.status ? ` status=${result.status}` : ""}`,
    "error",
  );
  process.exitCode = 1;
}

main().catch(() => {
  log("backup failure email sender encountered an internal error", "error");
  process.exitCode = 1;
});
