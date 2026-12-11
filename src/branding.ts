/** Organization-owned identity helpers. Generic runtime code never supplies an institution identity. */
import type { Repo } from "./db/repo";
import type { OrganizationTheme } from "./types";
import { EMAIL_BANNER_BASE64 } from "./web/logo";

export const DEFAULT_ORGANIZATION_NAME = "Organization";

export function organizationName(repo: Pick<Repo, "getOrganization" | "getOrganizationSetting">, organizationId: number): string {
  const organization = repo.getOrganization(organizationId);
  if (organization?.name?.trim()) {
    // Organization #1 may still be edited by an older Settings client that
    // writes the mirrored name into that organization's own settings. Another
    // tenant's value is never consulted.
    if (organizationId === 1) {
      const mirrored = repo.getOrganizationSetting(1, "institution_name", "").trim();
      if (mirrored && mirrored !== DEFAULT_ORGANIZATION_NAME) return mirrored;
    }
    return organization.name.trim();
  }
  // Compatibility for databases created before the organization table. This is
  // a migration bridge, not a product identity; new organizations always have a row.
  // A fresh install has no organization at all yet: its public pages show the
  // neutral placeholder rather than borrowing a tenant's name (or crashing).
  if (!organization) return DEFAULT_ORGANIZATION_NAME;
  return repo.getOrganizationSetting(organizationId, "institution_name", DEFAULT_ORGANIZATION_NAME).trim() || DEFAULT_ORGANIZATION_NAME;
}

/** Kept as a source-compatible alias for integrations written before WLR. */
export const institutionName = organizationName;

export function organizationTheme(repo: Repo, organizationId: number): OrganizationTheme {
  const theme = repo.getOrganization(organizationId)?.theme;
  const previousDefault = theme && (
    (theme.primary.toLowerCase() === "#334155" && theme.accent.toLowerCase() === "#0f766e") ||
    (theme.primary.toLowerCase() === "#672b3c" && theme.accent.toLowerCase() === "#c7b69e") ||
    (theme.primary.toLowerCase() === "#660033" && theme.accent.toLowerCase() === "#d5a0b1") ||
    (theme.primary.toLowerCase() === "#650019" && theme.accent.toLowerCase() === "#e18b9a") ||
    (theme.primary.toLowerCase() === "#650019" && theme.accent.toLowerCase() === "#c89a4a")
  );
  // Primary identity moved to the purple/plum system; legacy default pairs resolve to the current UI palette.
  if (!theme || previousDefault) return { primary: "#3b1d5f", accent: "#9a78c7" };
  return theme;
}

export function organizationLogo(repo: Repo, organizationId: number): string | null {
  return repo.getOrganization(organizationId)?.logo ?? null;
}

/**
 * PPR P1-5: sender identity applied to every outgoing message.
 *
 * The From ADDRESS is the connected mailbox of THIS organization: mail a
 * customer sends must leave through that customer's own sender, never through
 * whichever mailbox happens to be connected for somebody else. When the
 * organization has no connection, no From address is forced and the send path
 * reports that mail is not connected for it.
 */
export function organizationSender(
  repo: Pick<Repo, "getOrganization" | "getMailConnection">,
  organizationId: number
): { fromName: string | null; fromAddress: string | null; replyTo: string | null } {
  const org = repo.getOrganization(organizationId);
  const connection = repo.getMailConnection(organizationId);
  return {
    fromName: org?.from_name?.trim() || null,
    fromAddress: connection?.address?.trim() || null,
    replyTo: org?.reply_to?.trim() || null,
  };
}

/**
 * Read a branding setting for ONE organization.
 *
 * These belong to the customer: a banner, a signature and a tagline are that
 * organization's identity and are read from that organization's settings only.
 * Nothing falls back to another tenant (reading the bare installation key for
 * every tenant is what handed organization 1's banner to everyone — BUG-10).
 */
export function orgSetting(
  repo: Pick<Repo, "getOrganizationSetting">,
  key: string,
  organizationId: number,
  fallback = ""
): string {
  return repo.getOrganizationSetting(organizationId, key, "").trim() || fallback;
}

/** Write a branding setting for one organization — the counterpart of `orgSetting`. */
export function setOrgSetting(
  repo: Pick<Repo, "setOrganizationSetting" | "deleteOrganizationSetting">,
  key: string,
  organizationId: number,
  value: string
): void {
  if (value === "") repo.deleteOrganizationSetting(organizationId, key);
  else repo.setOrganizationSetting(organizationId, key, value);
}

/** Resolve an organization logo into the email-banner shape when possible. */
export function emailBanner(repo: Repo, organizationId: number): { mime: string; base64: string } | null {
  // Prefer this organization's own uploaded banner, then its logo, then the
  // built-in default mark.
  const configured = orgSetting(repo, "email_banner", organizationId);
  if (configured) {
    return {
      mime: orgSetting(repo, "email_banner_mime", organizationId, "image/jpeg") || "image/jpeg",
      base64: configured,
    };
  }
  const logo = organizationLogo(repo, organizationId);
  const match = logo?.match(/^data:([^;]+);base64,(.+)$/);
  return match ? { mime: match[1], base64: match[2] } : { mime: "image/svg+xml", base64: EMAIL_BANNER_BASE64 };
}


/** Optional email signature block (name, title, phone, extra line). */
export function organizationSignature(
  repo: Pick<Repo, "getOrganizationSetting" | "getOrganization">,
  organizationId: number
): { name: string; title: string; phone: string; line: string } {
  // Scoped per organization: one tenant's signature must never ride on another
  // tenant's mail (BUG-10).
  const g = (k: string) => orgSetting(repo, k, organizationId);
  return {
    name: g("signature_name"),
    title: g("signature_title"),
    phone: g("signature_phone"),
    line: g("signature_line"),
  };
}

export function formatSignatureHtml(sig: { name: string; title: string; phone: string; line: string }, institution: string): string {
  const parts: string[] = [];
  if (sig.name) parts.push(`<strong style="color:#1f1729">${sig.name.replace(/</g, "")}</strong>`);
  if (sig.title) parts.push(`<span style="color:#6b6179">${sig.title.replace(/</g, "")}</span>`);
  if (sig.phone) parts.push(`<span style="color:#6b6179">${sig.phone.replace(/</g, "")}</span>`);
  if (sig.line) parts.push(`<span style="color:#6b6179">${sig.line.replace(/</g, "")}</span>`);
  if (!parts.length && institution) parts.push(`<strong style="color:#1f1729">${institution.replace(/</g, "")}</strong>`);
  if (!parts.length) return "";
  return `<div style="margin-top:24px;padding-top:16px;border-top:1px solid #e4dceb;font-size:13px;line-height:1.5">${parts.join("<br>")}</div>`;
}

/**
 * True when the body already ends in a signature block, so appending ours would
 * double it.
 *
 * Both MIME paths used to decide this differently — and the web one also
 * treated "the body happens to mention the signer's name" as signed, so a
 * quoted reply lost its signature entirely (BUG-16). One helper, one answer.
 */
export function bodyAlreadySigned(body: string, signatureText: string): boolean {
  if (!signatureText) return false;
  if (body.trimEnd().endsWith(signatureText.trim())) return true;
  // Our own "--" block, and the "-- " convention most mail clients insert.
  return /\n--[ \t]*\r?\n/.test(body) || /\n--[ \t]*$/.test(body);
}

export function formatSignatureText(sig: { name: string; title: string; phone: string; line: string }, institution: string): string {
  const parts = [sig.name, sig.title, sig.phone, sig.line].filter(Boolean);
  if (!parts.length && institution) parts.push(institution);
  if (!parts.length) return "";
  return "\n\n--\n" + parts.join("\n");
}
