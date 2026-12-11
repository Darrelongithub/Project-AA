import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneLocalBackups } from "../src/ops/backupRetention";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-aa-backup-retention-"));
  tempDirs.push(dir);
  return dir;
}

function createAt(dir: string, name: string, mtimeMs: number): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "test backup");
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

describe("local encrypted backup retention", () => {
  it("prunes only expired encrypted snapshots and manifests, retaining recent and unrelated files", () => {
    const dir = tempDir();
    const now = Date.UTC(2026, 11, 9);
    const cutoff = now - 30 * 86_400_000;
    const oldSnapshot = createAt(dir, "email-sorter-2026-10-01T00-00-00-000Z.sqlite.enc", cutoff - 1);
    const oldManifest = createAt(dir, "email-sorter-2026-10-01T00-00-00-000Z.sqlite.enc.manifest.json", cutoff - 1);
    const recentSnapshot = createAt(dir, "email-sorter-2026-12-08T00-00-00-000Z.sqlite.enc", now - 1);
    const boundaryManifest = createAt(dir, "email-sorter-2026-11-09T00-00-00-000Z.sqlite.enc.manifest.json", cutoff);
    const unrelated = createAt(dir, "notes.sqlite.enc", cutoff - 1);
    const plaintext = createAt(dir, "email-sorter-old.sqlite", cutoff - 1);

    expect(pruneLocalBackups(dir, 30, now)).toBe(true);
    expect(fs.existsSync(oldSnapshot)).toBe(false);
    expect(fs.existsSync(oldManifest)).toBe(false);
    expect(fs.existsSync(recentSnapshot)).toBe(true);
    expect(fs.existsSync(boundaryManifest)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(fs.existsSync(plaintext)).toBe(true);
  });

  it("reports inaccessible backup directories and rejects invalid retention inputs", () => {
    const missing = path.join(tempDir(), "missing");
    expect(pruneLocalBackups(missing, 30)).toBe(false);
    expect(() => pruneLocalBackups(missing, 0)).toThrow(/retentionDays/);
    expect(() => pruneLocalBackups(missing, 3651)).toThrow(/retentionDays/);
  });
});
