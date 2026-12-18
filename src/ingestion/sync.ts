/**
 * Gmail sync settings (round 11) — the fetch window and credential checks,
 * split out of serve.ts so the web layer and the CLI share ONE definition.
 *
 * Production feedback: "I can't see all my mail". The every-minute poll was
 * real — but it only ever looked back a 2-day window (env-only, invisible
 * to the operator), so anything older was never ingested and "All Mail"
 * could never actually be ALL mail. The window is now a Settings value
 * (shown on the connections card) with a one-off backfill for deeper
 * history.
 *
 * The window is CUSTOMER-owned: one organization may pull a year of history
 * while another keeps a fortnight, so every read names its organization.
 */

import { instantIso } from "../db/retention";

export const DEFAULT_LOOKBACK_DAYS = 14;
export const MAX_LOOKBACK_DAYS = 365;
/** The one-off backfill offers these windows (deeper history, paid for in API calls). */
export const BACKFILL_WINDOWS = [30, 90, 365];

/** Clamp an explicitly supplied numeric window, matching organization settings. */
export function clampLookbackDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LOOKBACK_DAYS;
  return Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.round(value)));
}

export type SettingsReader = {
  /** Installation-wide settings (deployment knobs). */
  getSetting?(key: string, dflt: string): string;
  /** Customer-owned settings, for ONE organization. */
  getOrganizationSetting(organizationId: number, key: string, dflt: string): string;
};

/** Organization's own value > env value > default — clamped to 1..365. */
export function resolveLookbackDays(repo: SettingsReader, organizationId: number, envDays?: number): number {
  const raw = repo.getOrganizationSetting(organizationId, "gmail_lookback_days", "").trim();
  const v = raw !== "" ? Number(raw) : (envDays ?? DEFAULT_LOOKBACK_DAYS);
  return clampLookbackDays(v);
}

/**
 * D2 reconnection floor: was this message received BEFORE the instant at which
 * the organization's processed-mail ledger was purged?
 *
 * A normal sync must not process such a message — its "already handled" record
 * no longer exists, but the mail is old history, not new work. Comparisons use
 * the same instant normalisation as the retention sweeps, and an unparseable
 * side never skips: ambiguous dates must never silently drop mail.
 */
export function receivedBeforeReconnectFloor(receivedAt: string, reconnectFloorAt: string | null | undefined): boolean {
  if (!reconnectFloorAt) return false;
  const received = instantIso(receivedAt);
  const floor = instantIso(reconnectFloorAt);
  if (!received || !floor) return false;
  return received < floor;
}
