import * as fs from "node:fs";
import * as path from "node:path";

const BACKUP_FILE = /^email-sorter-.+\.sqlite\.enc(?:\.manifest\.json)?$/;
const DAY_MS = 86_400_000;

/** Prune only this application's encrypted snapshots and sidecar manifests. */
export function pruneLocalBackups(outDir: string, retentionDays: number, nowMs = Date.now()): boolean {
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error("retentionDays must be an integer from 1 to 3650");
  }
  if (!Number.isFinite(nowMs)) throw new Error("nowMs must be a finite timestamp");
  const cutoff = nowMs - retentionDays * DAY_MS;
  let names: string[];
  try {
    names = fs.readdirSync(outDir);
  } catch {
    return false;
  }

  let ok = true;
  for (const name of names) {
    if (!BACKUP_FILE.test(name)) continue;
    const file = path.join(outDir, name);
    try {
      if (fs.statSync(file).mtimeMs >= cutoff) continue;
      fs.unlinkSync(file);
    } catch (error) {
      // A concurrent backup/pruner may already have removed the file.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") ok = false;
    }
  }
  return ok;
}
