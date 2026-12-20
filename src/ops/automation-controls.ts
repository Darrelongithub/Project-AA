/**
 * Reliability & Operational Controls:
 *  - Automation pause switch (halts automated sends without disconnecting Gmail)
 *  - Configurable hourly/daily sending rate limits
 *  - Synchronization staleness detection
 *  - Safe retry backoff math for the durable job queue
 */
import type { Repo } from "../db/repo";

export function isAutomationPaused(repo: Repo, organizationId: number): boolean {
  return repo.getOrganizationSetting(organizationId, "automation_paused", "0") === "1";
}

export function setAutomationPaused(repo: Repo, organizationId: number, paused: boolean, actor: string): void {
  repo.setOrganizationSetting(organizationId, "automation_paused", paused ? "1" : "0");
  repo.audit(null, actor, paused ? "automation_paused" : "automation_resumed",
    paused ? "Automated sending paused without disconnecting mailbox" : "Automated sending resumed");
}

export function sendLimitsForOrg(repo: Repo, organizationId: number): { hourly: number; daily: number; bulkPerCampaign: number } {
  const num = (key: string, dflt: number, min: number, max: number): number => {
    const raw = Number(repo.getOrganizationSetting(organizationId, key, String(dflt)));
    return Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.floor(raw))) : dflt;
  };
  return {
    hourly: num("hourly_send_limit", 100, 1, 5000),
    daily: num("daily_send_limit", 500, 1, 20000),
    bulkPerCampaign: num("bulk_send_limit", 250, 1, 10000),
  };
}

export function sendUsageCounts(repo: Repo, organizationId: number): { lastHour: number; lastDay: number } {
  const hour = repo.db.prepare(
    `SELECT COALESCE(SUM(recipient_count), 0) AS n FROM email_send_log WHERE organization_id = ? AND sent_at >= datetime('now', '-1 hour')`
  ).get(organizationId) as { n: number };
  const day = repo.db.prepare(
    `SELECT COALESCE(SUM(recipient_count), 0) AS n FROM email_send_log WHERE organization_id = ? AND sent_at >= datetime('now', '-1 day')`
  ).get(organizationId) as { n: number };
  return { lastHour: Number(hour?.n ?? 0), lastDay: Number(day?.n ?? 0) };
}

export function checkSendRateLimit(repo: Repo, organizationId: number, count = 1): { allowed: boolean; reason?: string; lastHour: number; lastDay: number; limits: ReturnType<typeof sendLimitsForOrg> } {
  const limits = sendLimitsForOrg(repo, organizationId);
  const usage = sendUsageCounts(repo, organizationId);
  if (usage.lastHour + count > limits.hourly) {
    return { allowed: false, reason: `Hourly sending limit reached (${usage.lastHour}/${limits.hourly})`, ...usage, limits };
  }
  if (usage.lastDay + count > limits.daily) {
    return { allowed: false, reason: `Daily sending limit reached (${usage.lastDay}/${limits.daily})`, ...usage, limits };
  }
  return { allowed: true, ...usage, limits };
}

export function recordOutboundSend(repo: Repo, organizationId: number, kind = "single", recipientCount = 1, channel = "gmail"): void {
  repo.db.prepare(
    `INSERT INTO email_send_log (organization_id, channel, kind, recipient_count) VALUES (?,?,?,?)`
  ).run(organizationId, channel, kind, Math.max(1, recipientCount));
}

export function retryBackoffIso(attempts: number): string {
  // Exponential backoff: 2m, 10m, 30m, 2h, 6h
  const minutes = [2, 10, 30, 120, 360][Math.min(Math.max(0, attempts - 1), 4)];
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export function detectStaleMailboxes(repo: Repo, maxStaleMinutes = 120): Array<{ organizationId: number; address: string; lastSyncAt: string | null; minutesSinceSync: number | null }> {
  const stale: Array<{ organizationId: number; address: string; lastSyncAt: string | null; minutesSinceSync: number | null }> = [];
  for (const conn of repo.listMailConnections()) {
    if (conn.lifecycle_state !== "connected" || conn.disabled === "1" || !conn.refresh_token.trim()) continue;
    if (!conn.last_sync_success_at) {
      stale.push({ organizationId: conn.organization_id, address: conn.address, lastSyncAt: null, minutesSinceSync: null });
      continue;
    }
    const ms = Date.parse(conn.last_sync_success_at);
    if (!Number.isFinite(ms)) continue;
    const mins = Math.round((Date.now() - ms) / 60_000);
    if (mins > maxStaleMinutes) {
      stale.push({ organizationId: conn.organization_id, address: conn.address, lastSyncAt: conn.last_sync_success_at, minutesSinceSync: mins });
    }
  }
  return stale;
}
