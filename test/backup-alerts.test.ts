import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertBackupFailure, alertBackupSuccess, notifyWebhook } from "../src/db/backupAlerts";

/**
 * BACKUP_ALERT_WEBHOOK delivery reporting:
 * - success is a 2xx response only; non-2xx is a notification failure,
 * - the webhook URL embeds a token, so logs must never contain the URL, the
 *   token, or a raw exception message that carries them — category only,
 * - a notification failure never throws into (or masks) the backup result.
 */
const SECRET_URL = "https://hooks.example.test/services/T0PSECRETTOKEN?key=AN0THERSECRET";
const SECRETS = ["T0PSECRETTOKEN", "AN0THERSECRET", "hooks.example.test", SECRET_URL];

describe("backup alert webhook delivery", () => {
  const originalWebhook = process.env.BACKUP_ALERT_WEBHOOK;
  let logged: string[];

  const captureLogs = (): void => {
    logged = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  };

  const expectNoSecretsLogged = (): void => {
    const joined = logged.join("\n");
    for (const secret of SECRETS) expect(joined).not.toContain(secret);
  };

  beforeEach(() => {
    process.env.BACKUP_ALERT_WEBHOOK = SECRET_URL;
    captureLogs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalWebhook === undefined) delete process.env.BACKUP_ALERT_WEBHOOK;
    else process.env.BACKUP_ALERT_WEBHOOK = originalWebhook;
  });

  it("reports a 2xx response as delivered, with no failure log", async () => {
    const fetchMock = vi.fn(async () => ({ status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: true, status: 204 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).not.toContain("webhook failed");
    expectNoSecretsLogged();
  });

  it("treats a non-2xx response as a notification failure and logs only the status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 503 })));

    const result = await notifyWebhook({ event: "backup_failed" });

    expect(result).toEqual({ delivered: false, reason: "http_status", status: 503 });
    const joined = logged.join("\n");
    expect(joined).toContain("backup alert webhook failed");
    expect(joined).toContain("HTTP 503");
    expectNoSecretsLogged();
  });

  it("treats a redirect-final non-2xx (3xx) as a failure, not a delivery", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 302 })));

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: false, reason: "http_status", status: 302 });
    expectNoSecretsLogged();
  });

  it("reports a timeout by category, without the raw error", async () => {
    const timeoutError = new Error(`AbortSignal timed out while calling ${SECRET_URL}`);
    timeoutError.name = "TimeoutError";
    vi.stubGlobal("fetch", vi.fn(async () => { throw timeoutError; }));

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: false, reason: "timeout" });
    const joined = logged.join("\n");
    expect(joined).toContain("timed out");
    expect(joined).not.toContain("AbortSignal timed out while calling");
    expectNoSecretsLogged();
  });

  it("never logs a raw fetch error message that embeds the webhook URL/token", async () => {
    const leaky = new TypeError(`fetch failed for ${SECRET_URL} (cause: connect ECONNREFUSED)`);
    vi.stubGlobal("fetch", vi.fn(async () => { throw leaky; }));

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: false, reason: "network_error" });
    const joined = logged.join("\n");
    expect(joined).toContain("network error");
    expect(joined).not.toContain("fetch failed for");
    expect(joined).not.toContain("ECONNREFUSED");
    expectNoSecretsLogged();
  });

  it("does not call fetch when no webhook is configured", async () => {
    delete process.env.BACKUP_ALERT_WEBHOOK;
    const fetchMock = vi.fn(async () => ({ status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: false, reason: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a non-HTTPS webhook URL without logging it", async () => {
    process.env.BACKUP_ALERT_WEBHOOK = "http://hooks.example.test/T0PSECRETTOKEN";
    const fetchMock = vi.fn(async () => ({ status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await notifyWebhook({ event: "backup_ok" });

    expect(result).toEqual({ delivered: false, reason: "invalid_url" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("not HTTPS");
    expectNoSecretsLogged();
  });

  it("keeps notification failure separate: alert entry points never throw", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 500 })));

    expect(() => alertBackupSuccess("/backups/snap-1.enc", 1234)).not.toThrow();
    // Fire-and-forget: let the detached notify promise settle.
    await vi.waitFor(() => {
      expect(logged.join("\n")).toContain("HTTP 500");
    });
    expectNoSecretsLogged();
  });

  it("alertBackupFailure still records the failure line when the webhook rejects", async () => {
    const leaky = new Error(`POST ${SECRET_URL} failed`);
    vi.stubGlobal("fetch", vi.fn(async () => { throw leaky; }));

    expect(() => alertBackupFailure("disk full", "/tmp/backup-alerts-test-unused/alerts.log")).not.toThrow();
    await vi.waitFor(() => {
      expect(logged.join("\n")).toContain("network error");
    });
    // The operator-facing failure line (stderr + alert log) is the caller's
    // safe message; the webhook secret must not ride along in any log line.
    expect(logged.join("\n")).toContain("backup-failure disk full");
    expectNoSecretsLogged();
  });
});
