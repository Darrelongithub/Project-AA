/**
 * Extensible integration registry, HMAC-SHA256 webhook signer, and signed
 * unsubscribe token helper. Keeps external connector architecture honest:
 * active integrations are live today; roadmap connectors expose clean
 * interface contracts without faking external connectivity.
 */
import * as crypto from "node:crypto";
import { validateSafeExternalUrl } from "../knowledge";

export interface IntegrationConnectorDescriptor {
  key: string;
  name: string;
  category: "email" | "documents" | "data" | "calendar" | "messaging" | "api";
  status: "active" | "ready_export" | "roadmap";
  description: string;
  capabilities: string[];
}

export const INTEGRATION_REGISTRY: IntegrationConnectorDescriptor[] = [
  {
    key: "gmail",
    name: "Gmail",
    category: "email",
    status: "active",
    description: "Secure OAuth 2.0 connection for inbox synchronization, threading, attachments, and sending (supports multiple institutional accounts).",
    capabilities: ["Real-time sync", "Multiple inboxes", "Read/send via OAuth", "Revocation"],
  },
  {
    key: "calendar_ics",
    name: "Calendar (ICS Feed)",
    category: "calendar",
    status: "active",
    description: "Export scheduled emails, recurring notices, and institutional deadlines as RFC-5545 .ics feeds for Google Calendar or Outlook.",
    capabilities: ["Scheduled sends feed", "Academic deadlines", "Recurring events"],
  },
  {
    key: "google_sheets_csv",
    name: "Google Sheets / CSV",
    category: "data",
    status: "active",
    description: "Formula-safe CSV import/export for contacts, payment statuses, analytics reports, and mailing lists.",
    capabilities: ["Contact import", "Analytics CSV", "Payment status sync"],
  },
  {
    key: "webhooks",
    name: "Outbound Webhooks",
    category: "api",
    status: "active",
    description: "Deliver HMAC-SHA256 signed JSON event payloads to external ERP, school, or automation tools.",
    capabilities: ["Signed payloads", "Event filters", "Delivery logs", "SSRF protection"],
  },
  {
    key: "rest_api",
    name: "REST API v1",
    category: "api",
    status: "active",
    description: "Scoped, revocable Bearer API keys for integrating external institutional software.",
    capabilities: ["Cases & contacts", "Scheduled emails", "Payment status feed", "Analytics"],
  },
  {
    key: "google_drive",
    name: "Google Drive",
    category: "documents",
    status: "ready_export",
    description: "Connector interface ready for pulling approved institutional documents into the Knowledge Base.",
    capabilities: ["Knowledge base sync", "Document versioning", "Read-only scoping"],
  },
  {
    key: "microsoft_outlook",
    name: "Microsoft Outlook / 365",
    category: "email",
    status: "roadmap",
    description: "Planned Graph API adapter implementing the same MailConnector interface as Gmail.",
    capabilities: ["Shared mailboxes", "OAuth 2.0", "Two-way sync"],
  },
  {
    key: "sms_gateway",
    name: "SMS Providers",
    category: "messaging",
    status: "roadmap",
    description: "Planned NotificationChannel adapter for urgent deadline and fee alerts.",
    capabilities: ["Delivery receipts", "Opt-out sync", "Rate limiting"],
  },
  {
    key: "whatsapp_business",
    name: "WhatsApp Business",
    category: "messaging",
    status: "roadmap",
    description: "Planned approved-template channel for parent and applicant notifications.",
    capabilities: ["Template messages", "Consent enforcement", "Inbound routing"],
  },
];

export const WEBHOOK_EVENTS = [
  "email.received",
  "email.sent",
  "case.created",
  "case.updated",
  "workflow.executed",
  "campaign.sent",
  "followup.sent",
  "incident.logged",
] as const;

export function signWebhookPayload(secret: string, timestamp: string, payloadJson: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${payloadJson}`).digest("hex");
}

export async function dispatchOutboundWebhook(
  targetUrl: string,
  secret: string,
  eventName: string,
  payload: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; statusCode: number | null; error: string }> {
  const check = validateSafeExternalUrl(targetUrl);
  if (!check.ok || !check.url) {
    return { ok: false, statusCode: null, error: check.error || "Unsafe webhook URL" };
  }
  const timestamp = new Date().toISOString();
  const body = JSON.stringify({ event: eventName, timestamp, data: payload });
  const sig = signWebhookPayload(secret, timestamp, body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(check.url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-ARS-Event": eventName,
        "X-ARS-Timestamp": timestamp,
        "X-ARS-Signature": `sha256=${sig}`,
      },
      body,
      signal: controller.signal,
    });
    return {
      ok: res.ok,
      statusCode: res.status,
      error: res.ok ? "" : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function generateApiKey(): { rawKey: string; prefix: string; hash: string } {
  const rawKey = `ars_${crypto.randomBytes(24).toString("base64url")}`;
  const prefix = rawKey.slice(0, 12);
  const hash = hashApiKey(rawKey);
  return { rawKey, prefix, hash };
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(String(rawKey ?? "")).digest("hex");
}

function unsubscribeSecret(): string {
  return process.env.SECRETS_ENCRYPTION_KEY?.trim() || process.env.SESSION_SECRET?.trim() || "ars-unsubscribe-hmac-dev-key";
}

export function createUnsubscribeToken(organizationId: number, email: string): string {
  const payload = Buffer.from(JSON.stringify({ o: organizationId, e: email.trim().toLowerCase() }), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token: string): { organizationId: number; email: string } | null {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { o?: number; e?: string };
    if (!Number.isInteger(parsed.o) || (parsed.o ?? 0) < 1 || typeof parsed.e !== "string" || !parsed.e.includes("@")) {
      return null;
    }
    return { organizationId: parsed.o!, email: parsed.e.trim().toLowerCase() };
  } catch {
    return null;
  }
}
