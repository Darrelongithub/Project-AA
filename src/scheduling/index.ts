/**
 * Time-zone-aware email scheduling, recurrence calculation, and ICS calendar export.
 * Uses Node's built-in Intl.DateTimeFormat for DST-safe IANA conversions with zero
 * external dependencies.
 */

export type RecurrenceKind = "none" | "daily" | "weekly" | "monthly" | "quarterly";

export const COMMON_TIMEZONES = [
  "Africa/Nairobi",
  "UTC",
  "Europe/London",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Australia/Sydney",
  "Africa/Lagos",
  "Africa/Johannesburg",
  "Africa/Cairo",
];

export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(tz: string | undefined | null, fallback = "UTC"): string {
  const candidate = String(tz ?? "").trim();
  if (isValidTimeZone(candidate)) return candidate;
  if (isValidTimeZone(fallback)) return fallback;
  return "UTC";
}

function partsInTimeZone(date: Date, timeZone: string): {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = Number(part.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

/**
 * Convert a local wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in an IANA
 * timezone to a canonical UTC ISO timestamp. Handles DST shifts by iterating the
 * offset calculation twice.
 */
export function localDateTimeToUtcIso(dateStr: string, timeStr: string, timeZone: string): string | null {
  const dm = String(dateStr ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(timeStr ?? "").trim().match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!dm || !tm) return null;
  const year = Number(dm[1]);
  const month = Number(dm[2]);
  const day = Number(dm[3]);
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  const second = Number(tm[3] ?? "0");
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const tz = normalizeTimeZone(timeZone, "UTC");
  // Reject impossible calendar dates (e.g. Feb 30)
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }

  const desiredWallMs = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = desiredWallMs;
  for (let i = 0; i < 3; i++) {
    const p = partsInTimeZone(new Date(guess), tz);
    const seenWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = desiredWallMs - seenWallMs;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess).toISOString();
}

/** Format a UTC ISO instant for display in the institution's configured timezone. */
export function formatInTimeZone(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const tz = normalizeTimeZone(timeZone, "UTC");
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d) + ` (${tz})`;
}

/** Compute the next UTC run instant for a recurring schedule, clamped cleanly for month ends. */
export function nextRecurrenceIso(
  currentIso: string,
  recurrence: RecurrenceKind,
  interval = 1,
  timeZone = "UTC",
  endAtIso?: string | null,
): string | null {
  if (recurrence === "none") return null;
  const step = Math.max(1, Math.min(365, Math.floor(interval || 1)));
  const current = new Date(currentIso);
  if (Number.isNaN(current.getTime())) return null;
  const tz = normalizeTimeZone(timeZone, "UTC");
  const p = partsInTimeZone(current, tz);
  const timePart = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")}`;

  let nextDate: Date;
  if (recurrence === "daily") {
    nextDate = new Date(Date.UTC(p.year, p.month - 1, p.day + step));
  } else if (recurrence === "weekly") {
    nextDate = new Date(Date.UTC(p.year, p.month - 1, p.day + step * 7));
  } else {
    const monthsToAdd = recurrence === "quarterly" ? step * 3 : step;
    const totalMonths = p.year * 12 + (p.month - 1) + monthsToAdd;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = (totalMonths % 12) + 1;
    const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
    nextDate = new Date(Date.UTC(targetYear, targetMonth - 1, Math.min(p.day, lastDay)));
  }

  const datePart = `${nextDate.getUTCFullYear()}-${String(nextDate.getUTCMonth() + 1).padStart(2, "0")}-${String(nextDate.getUTCDate()).padStart(2, "0")}`;
  const candidate = localDateTimeToUtcIso(datePart, timePart, tz);
  if (!candidate) return null;
  if (endAtIso) {
    const endMs = new Date(endAtIso).getTime();
    if (Number.isFinite(endMs) && new Date(candidate).getTime() > endMs) return null;
  }
  return candidate;
}

export function splitRecipients(raw: string): string[] {
  return [...new Set(
    String(raw ?? "")
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
  )];
}

function icsEscape(value: string): string {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

function icsStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "20260101T000000Z";
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export interface CalendarEventItem {
  uid: string;
  title: string;
  description?: string;
  startIso: string;
}

/** Generate RFC-5545 iCalendar feed for scheduled emails and academic/institutional deadlines. */
export function buildCalendarIcs(calendarName: string, events: CalendarEventItem[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ARS//Institutional Schedule//EN",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${icsEscape(calendarName)}`,
  ];
  for (const ev of events) {
    const stamp = icsStamp(ev.startIso);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${icsEscape(ev.uid)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${stamp}`,
      `SUMMARY:${icsEscape(ev.title)}`,
      ...(ev.description ? [`DESCRIPTION:${icsEscape(ev.description)}`] : []),
      "END:VEVENT"
    );
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}
