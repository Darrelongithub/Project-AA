/**
 * RFC-4180 CSV parser, contact field normalization, formula-injection guard,
 * and duplicate-contact detection for Contact Directory & Bulk Import.
 */

export interface ParsedContactRow {
  email: string;
  full_name: string;
  phone: string;
  organization_label: string;
  category: string;
  consent_status: "opted_in" | "neutral" | "unsubscribed";
  custom_fields: Record<string, string>;
}

export interface CsvImportResult {
  rows: ParsedContactRow[];
  skipped: Array<{ line: number; reason: string }>;
}

export function normalizeEmail(raw: string): string {
  return String(raw ?? "").trim().toLowerCase();
}

export function normalizePhone(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  const plus = trimmed.startsWith("+") ? "+" : "";
  return plus + trimmed.replace(/\D/g, "");
}

export function csvCellSafe(value: unknown): string {
  const s = String(value ?? "");
  // Prevent Excel/Sheets formula execution on CSV export
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

/** Minimal RFC-4180 parser handling quoted commas, quotes, and CRLF/LF newlines. */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const text = String(input ?? "").replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

const KNOWN_COLS = new Set([
  "email", "email_address", "e-mail",
  "full_name", "name", "contact_name",
  "phone", "mobile", "telephone", "tel",
  "organization", "organization_label", "company", "school",
  "category", "group", "type", "role",
  "consent", "consent_status",
]);

export function parseContactsCsv(csvText: string, maxRows = 5000): CsvImportResult {
  const matrix = parseCsv(csvText);
  if (matrix.length < 2) return { rows: [], skipped: [{ line: 1, reason: "CSV must include a header row and at least one contact row" }] };
  const headers = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  const emailIdx = headers.findIndex((h) => ["email", "email_address", "e-mail"].includes(h));
  if (emailIdx < 0) {
    return { rows: [], skipped: [{ line: 1, reason: "Missing required 'email' column header" }] };
  }

  const rows: ParsedContactRow[] = [];
  const skipped: Array<{ line: number; reason: string }> = [];
  const limit = Math.min(matrix.length, maxRows + 1);

  for (let i = 1; i < limit; i++) {
    const cells = matrix[i];
    const get = (aliases: string[]): string => {
      const idx = headers.findIndex((h) => aliases.includes(h));
      return idx >= 0 ? String(cells[idx] ?? "").trim() : "";
    };
    const email = normalizeEmail(cells[emailIdx] ?? "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      skipped.push({ line: i + 1, reason: `Invalid email address "${email || "(blank)"}"` });
      continue;
    }
    const consentRaw = get(["consent", "consent_status"]).toLowerCase();
    const consent_status: ParsedContactRow["consent_status"] =
      ["opted_in", "yes", "true", "subscribed", "1"].includes(consentRaw) ? "opted_in"
        : ["unsubscribed", "no", "false", "opted_out", "0"].includes(consentRaw) ? "unsubscribed"
          : "neutral";

    const custom_fields: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h || KNOWN_COLS.has(h)) continue;
      const val = String(cells[c] ?? "").trim();
      if (val) custom_fields[h] = val;
    }

    rows.push({
      email,
      full_name: get(["full_name", "name", "contact_name"]),
      phone: get(["phone", "mobile", "telephone", "tel"]),
      organization_label: get(["organization", "organization_label", "company", "school"]),
      category: get(["category", "group", "type", "role"]) || "general",
      consent_status,
      custom_fields,
    });
  }

  if (matrix.length > maxRows + 1) {
    skipped.push({ line: maxRows + 2, reason: `Import capped at ${maxRows} rows per upload` });
  }
  return { rows, skipped };
}

export interface DuplicateContactGroup<T extends { id: number; email: string; full_name: string; phone: string }> {
  reason: "email" | "phone" | "name";
  key: string;
  contacts: T[];
}

export function findDuplicateContacts<T extends { id: number; email: string; full_name: string; phone: string }>(
  contacts: T[],
): DuplicateContactGroup<T>[] {
  const groups: DuplicateContactGroup<T>[] = [];
  const byEmail = new Map<string, T[]>();
  const byPhone = new Map<string, T[]>();
  const byName = new Map<string, T[]>();

  for (const c of contacts) {
    const email = normalizeEmail(c.email);
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), c]);
    const digits = normalizePhone(c.phone).replace(/\D/g, "");
    if (digits.length >= 7) {
      // Match international & local formats (e.g. +254712345678 and 0712345678)
      const phoneKey = digits.length >= 9 ? digits.slice(-9) : digits;
      byPhone.set(phoneKey, [...(byPhone.get(phoneKey) ?? []), c]);
    }
    const name = c.full_name.trim().toLowerCase().replace(/\s+/g, " ");
    if (name.length >= 4) byName.set(name, [...(byName.get(name) ?? []), c]);
  }

  for (const [key, list] of byEmail) if (list.length > 1) groups.push({ reason: "email", key, contacts: list });
  for (const [key, list] of byPhone) if (list.length > 1) groups.push({ reason: "phone", key, contacts: list });
  for (const [key, list] of byName) if (list.length > 1) groups.push({ reason: "name", key, contacts: list });
  return groups;
}
