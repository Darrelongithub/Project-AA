/**
 * Small, fail-closed helpers for the owner-only credential JSON files used by
 * the standalone backup-failure email sender.
 *
 * These files are deliberately kept outside the deployed application tree
 * (for example below the Fedora workstation's config directory during
 * authorization, then below /etc/ars on the VM). A file is accepted only when
 * it is a regular, non-symlink file with no group-write and no access for
 * "other" users. Supported modes are owner-only (0600/0400) and the
 * root:<service-group> deployment form (0640/0440). File contents and parse
 * errors are never included in thrown messages.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_PRIVATE_JSON_BYTES = 64 * 1024;

export type SecureJsonFileErrorCode =
  | "missing"
  | "not_regular_file"
  | "insecure_permissions"
  | "too_large"
  | "invalid_json"
  | "unavailable";

export class SecureJsonFileError extends Error {
  readonly code: SecureJsonFileErrorCode;

  constructor(code: SecureJsonFileErrorCode) {
    super("Private JSON file could not be used safely.");
    this.name = "SecureJsonFileError";
    this.code = code;
  }
}

const ACCEPTED_MODES = new Set([0o600, 0o640, 0o400, 0o440]);

function hasAcceptablePermissions(stat: fs.Stats): boolean {
  return ACCEPTED_MODES.has(stat.mode & 0o777);
}

export function assertPrivateJsonFile(file: string): fs.Stats {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    throw new SecureJsonFileError(code === "ENOENT" ? "missing" : "unavailable");
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new SecureJsonFileError("not_regular_file");
  }
  if (!hasAcceptablePermissions(stat)) {
    throw new SecureJsonFileError("insecure_permissions");
  }
  if (stat.size > MAX_PRIVATE_JSON_BYTES) {
    throw new SecureJsonFileError("too_large");
  }
  return stat;
}

export function readPrivateJsonFile<T>(file: string): T {
  assertPrivateJsonFile(file);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    throw new SecureJsonFileError(code === "ENOENT" ? "missing" : "unavailable");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SecureJsonFileError("invalid_json");
  }
}

function fsyncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some filesystems; the renamed file
    // has already been fsynced before the replace.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/**
 * Atomically replace a private JSON file. The temporary file is created with
 * O_EXCL and mode 0600 in the destination directory, fsynced, then renamed.
 * Existing parent directories are not chmodded: deployment directories such
 * as /etc/ars may be root-owned, while the auth helper's user config example
 * documents the owner-applied directory mode separately.
 */
export function writePrivateJsonFileAtomically(file: string, value: unknown): void {
  const directory = path.dirname(path.resolve(file));
  try {
    const parent = fs.lstatSync(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink()) {
      throw new SecureJsonFileError("unavailable");
    }
  } catch (error) {
    if (error instanceof SecureJsonFileError) throw error;
    const code = (error as { code?: unknown })?.code;
    if (code !== "ENOENT") throw new SecureJsonFileError("unavailable");
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new SecureJsonFileError("unavailable");
    }
  }

  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
  );
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch { /* rename preserved the 0600 temp mode */ }
    fsyncDirectory(directory);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    if (error instanceof SecureJsonFileError) throw error;
    throw new SecureJsonFileError("unavailable");
  }
}
