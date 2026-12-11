/**
 * `npm run retain` — data retention for sensitive case data.
 *
 * Completed cases and applicant-less Mail rows older than the configured
 * `retention_days` setting are archived as authenticated AES-256-GCM ciphertext
 * and then removed from the live database. Case age is measured from
 * `updated_at`; no-case Mail age is measured from the message timestamp `at`.
 * Cases that are not completed are never touched. The raw key must be supplied
 * out-of-band as ARCHIVE_ENCRYPTION_KEY; it is never stored beside the database
 * or an archive. Dead-letter retry metadata and external source-mailbox copies
 * are deliberately outside this sweep.
 */
import * as fs from "fs";
import { envInt } from "../util/envnum";
import * as path from "path";
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import { retentionDue } from "../db/retention";
import { decryptArchive, parseArchiveEncryptionKey, writeEncryptedArchive } from "../util/archiveCrypto";

function main(): void {
  const cfg = loadConfig();
  let archiveKey: Buffer;
  try {
    // Validate the external key before opening the database or creating any
    // archive files. Missing/invalid keys must never degrade to plaintext.
    archiveKey = parseArchiveEncryptionKey(process.env.ARCHIVE_ENCRYPTION_KEY);
  } catch (error) {
    console.error(`retain: ${error instanceof Error ? error.message : "invalid archive key"}`);
    process.exitCode = 1;
    return;
  }

  const repo = new Repo(openDb(cfg.dbPath));
  seedDefaults(repo, { live: cfg.mode === "live" });

  /** A corrupt value must not crash the run with an opaque RangeError from an
   *  Invalid Date — fall back to the documented 730-day default. */
  const retentionDaysFor = (organizationId: number): number =>
    envInt(repo.getOrganizationSetting(organizationId, "retention_days", "730"), 730);
  const archiveDir = path.resolve(path.dirname(path.resolve(cfg.dbPath)), "archive");
  fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const archiveDirStat = fs.lstatSync(archiveDir);
  if (!archiveDirStat.isDirectory() || archiveDirStat.isSymbolicLink()) {
    throw new Error(`retain: archive path is not a real directory: ${archiveDir}`);
  }
  // mkdir's mode only applies when it creates the directory. Tighten an
  // existing directory too, so old world-traversable archive directories do
  // not retain their previous permissions.
  fs.chmodSync(archiveDir, 0o700);

  // Realm: retention defaults to the LIVE realm (demo=0). Seeded demo data is
  // mock — sweeping it silently would destroy the demo environment. Pass
  // --all-realms (or RETAIN_ALL_REALMS=1) to include the demo realm too.
  const allRealms = process.argv.includes("--all-realms") || process.env.RETAIN_ALL_REALMS === "1";
  const realm: number | undefined = allRealms ? undefined : 0;

  // retentionDue normalises the two date formats before comparing — a raw
  // string compare archives cases up to 24 h early on the boundary day. Keep
  // one sweep instant so every organization is evaluated consistently.
  const sweepAt = Date.now();
  const cutoffFor = (days: number): string => new Date(sweepAt - days * 24 * 3600_000).toISOString();

  // Each customer uses its own retention window; one organization's shorter
  // period must never sweep another organization's cases or Mail rows.
  const candidates = repo.allApplicants(realm).filter((a) => {
    if (a.lifecycle !== "completed") return false;
    const cutoff = cutoffFor(retentionDaysFor(a.organization_id ?? 1));
    return retentionDue(a.updated_at, cutoff);
  });
  // Applicant-less Mail has no demo flag and is treated as live by the Mail
  // window. It remains org-scoped and uses that organization's own cutoff;
  // --all-realms only changes case selection.
  const emailCandidates = repo.listOrganizations().flatMap((organization) => {
    const days = retentionDaysFor(organization.id);
    const cutoff = cutoffFor(days);
    return repo.dueUnlinkedEmails(organization.id, cutoff).map((email) => ({ email, days, cutoff }));
  });

  let archived = 0;
  let emailArchived = 0;
  let failed = 0;
  let noLongerDue = 0;
  let emailNoLongerDue = 0;
  for (const candidate of candidates) {
    let archivePath = "";
    try {
      const days = retentionDaysFor(candidate.organization_id ?? 1);
      const cutoff = cutoffFor(days);
      const reference = repo.archiveAndDeleteDueApplicant(
        candidate.id,
        cutoff,
        days,
        (record) => {
          // Reference numbers come from persisted rows. Refuse path separators
          // or unexpected characters rather than letting a row choose a path.
          const ref = record.applicant.ref_number;
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ref)) {
            throw new Error("case has an invalid archive reference; no data was removed");
          }
          archivePath = path.join(archiveDir, `${ref}.json.enc`);
          const serialized = JSON.stringify(record, null, 2);

          if (fs.existsSync(archivePath)) {
            const existingStat = fs.lstatSync(archivePath);
            if (!existingStat.isFile() || existingStat.isSymbolicLink()) {
              throw new Error("existing archive path is not a regular file; no data was removed");
            }
            // Recover safely if the process stopped after the encrypted archive
            // was committed but before the database delete. Only delete when the
            // authenticated archive exactly matches this transaction's snapshot.
            const oldPlaintext = decryptArchive(fs.readFileSync(archivePath, "utf8"), archiveKey);
            const oldRecord = JSON.parse(oldPlaintext) as { archived_at?: unknown };
            const retryRecord = { ...record, archived_at: oldRecord.archived_at };
            if (JSON.stringify(oldRecord) !== JSON.stringify(retryRecord)) {
              throw new Error("existing archive does not match the current case; no data was removed");
            }
          } else {
            writeEncryptedArchive(archivePath, serialized, archiveKey);
            const verified = decryptArchive(fs.readFileSync(archivePath, "utf8"), archiveKey);
            if (verified !== serialized) {
              throw new Error("archive round-trip verification failed; no data was removed");
            }
          }
        }
      );
      if (!reference) {
        noLongerDue++;
        console.log(`retain: skipped ${candidate.ref_number}; it is no longer completed or past cutoff`);
        continue;
      }
      archived++;
      console.log(`retain: encrypted archive + removal ${reference} → ${archivePath}`);
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : "unknown failure";
      console.error(`retain: failed ${candidate.ref_number}; case remains in the live DB: ${message}`);
    }
  }

  for (const candidate of emailCandidates) {
    let archivePath = "";
    try {
      const emailId = candidate.email.id;
      const organizationId = candidate.email.organization_id;
      const archivedId = repo.archiveAndDeleteDueUnlinkedEmail(
        emailId,
        organizationId,
        candidate.cutoff,
        candidate.days,
        (record) => {
          if (!Number.isSafeInteger(record.email.id) || record.email.id < 1) {
            throw new Error("no-case email has an invalid archive id; no data was removed");
          }
          archivePath = path.join(archiveDir, `parked-email-${record.email.id}.json.enc`);
          const serialized = JSON.stringify(record, null, 2);

          if (fs.existsSync(archivePath)) {
            const existingStat = fs.lstatSync(archivePath);
            if (!existingStat.isFile() || existingStat.isSymbolicLink()) {
              throw new Error("existing email archive path is not a regular file; no data was removed");
            }
            // Recover safely if the process stopped after writing the archive
            // but before committing the row deletion. Only remove the live row
            // when the authenticated archive is this exact message snapshot.
            const oldPlaintext = decryptArchive(fs.readFileSync(archivePath, "utf8"), archiveKey);
            const oldRecord = JSON.parse(oldPlaintext) as { archived_at?: unknown };
            const retryRecord = { ...record, archived_at: oldRecord.archived_at };
            if (JSON.stringify(oldRecord) !== JSON.stringify(retryRecord)) {
              throw new Error("existing email archive does not match the live row; no data was removed");
            }
          } else {
            writeEncryptedArchive(archivePath, serialized, archiveKey);
            const verified = decryptArchive(fs.readFileSync(archivePath, "utf8"), archiveKey);
            if (verified !== serialized) {
              throw new Error("email archive round-trip verification failed; no data was removed");
            }
          }
        }
      );
      if (archivedId === undefined) {
        emailNoLongerDue++;
        console.log(`retain: skipped applicant-less email #${emailId}; it is no longer unlinked or past its organization's cutoff`);
        continue;
      }
      emailArchived++;
      console.log(`retain: encrypted archive + removal applicant-less email #${archivedId} → ${archivePath}`);
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : "unknown failure";
      console.error(`retain: failed applicant-less email #${candidate.email.id}; the live row remains: ${message}`);
    }
  }

  console.log(
    `retain: ${archived} completed case(s) and ${emailArchived} applicant-less Mail row(s) archived and removed; ` +
    `${noLongerDue} case(s) and ${emailNoLongerDue} Mail row(s) no longer eligible; ${failed} failed; ` +
    `${candidates.length + emailCandidates.length} initial candidate(s) (retention is each organization's own window; ` +
    `cases: ${allRealms ? "live + demo" : "live only"}; applicant-less Mail: live rows only, by organization).`
  );
  if (failed > 0) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(`retain: aborted before completing the sweep: ${error instanceof Error ? error.message : "unknown failure"}`);
  process.exitCode = 1;
}
