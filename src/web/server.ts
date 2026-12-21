/**
 * The web console (features 11–21, 27–35, 38–39):
 * staff dashboard, review queue, one-click case files, search/filters,
 * settings & templates, staff management, notifications, exports,
 * and the public applicant self-service status page.
 *
 * Server-rendered, self-contained, DB-backed sessions + CSRF.
 */
import * as crypto from "crypto";
import { FAVICON_BASE64, LOGO_BASE64, LOGO_WHITE_BASE64 } from "./logo";
import { FONT_GEIST_MONO_WOFF2, FONT_GEIST_WOFF2, FONT_MANROPE_WOFF2 } from "./fonts";
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { MailConnectionOwnershipError, Repo, type DesktopHandoffPurpose } from "../db/repo";
import { GmailClient, classifyGmailError } from "../ingestion/gmailClient";
import { transitionMailboxConnection, type MailboxVerifyResult } from "../ingestion/connections";
import { BillingRepository } from "../db/billing";
import { billingAccess, billingEnforcementMode } from "../billing/policy";
import { workspaceCreditUsage } from "./credit-usage";
import { sha256 } from "../billing/credit-terms";
import {
  AI_COST_DISCLOSURE_TEXT, AI_COST_DISCLOSURE_VERSION,
  acceptWorkspaceAiCostDisclosure, disableWorkspaceAi, workspaceAiState,
} from "../ai/workspace-ai";
import {
  CLOUD_VISION_DATA_SHARING_TEXT, CLOUD_VISION_DATA_SHARING_VERSION, CLOUD_VISION_PAID_ENABLED,
  applyUnclearDocumentSettings, cloudVisionMonthlySummary, loadCloudVisionConfig,
  resolveCloudVisionApiKey, resolveUnclearDocumentPlan,
  type CloudVisionFailureAction, type UnclearDocumentPolicy,
} from "../extraction/cloudVision";
import { mountBillingRoutes } from "./billing-routes";
import { mountArsRoutes } from "./ars-routes";
import { ArsRepo } from "../db/ars-repo";
import type { PipelineContext } from "../pipeline/adapters";
import { buildAdapters, resolveGeminiCredentials, senderDeliversFor } from "../pipeline/adapters";
import { loadConfig } from "../config";
import type { ApplicantRow, LifecycleStage, Permission } from "../types";
import { EMAIL_CATEGORIES, EMAIL_CATEGORY_LABELS, LIFECYCLE_LABELS, LIFECYCLE_ORDER, PERMISSIONS, PERMISSION_LABELS, type EmailCategory } from "../types";
import { checklistText, inspectTemplate, renderTemplate } from "../drafting";
import { docLabel } from "../rules";
import { fillSlots } from "../documents/matrix";
import { validateRuleTree } from "../rules/caseType";
import { evaluateStoredCase } from "../rules/evaluate";
import type { RuleAction, RuleCondition, WorkflowRule } from "../rules/workflow";
import { compareRuleOrder, describeRule, firstMatchingRule, rulesForCaseScope, ruleMatches } from "../rules/workflow";
import { categorizeEmail } from "../categorize";
import { queueOf, QUEUES, type QueueKey } from "../rules/queues";
import { getInboundAttachment } from "../intake/attachments";
import { PlanLimitExceededError, PLAN_LIMIT_LABELS } from "../billing/plans";
import { getPlanUsage, enforcePlanLimits, assertPlanCapacity, assertMailboxConnectionCapacity } from "../billing/usage";

import {
  accountPage, applicantsPage, casePage, composePage, composeWindowPage, configPage, dashboardPage, loginPage, mailPage, mailThreadPage, resetPasswordPage, setupPage,
  replayPage, securityConsolePage, settingsPage, staffPage, templatesPage, intakeTestPage, onboardingPage, aiUsagePage, aiUsageUnavailablePage, aiWorkflowPage,
} from "./pages";
import { registerPage } from "./register-page";
import { buildOnboardingChecklist, chooseWebForm, markTemplatesReviewed, recordSampleQueue, templateReviewDigest } from "../onboarding/progress";
import { authorizedAiStaffContext } from "../ai/gateway";
import { compileWorkflowDraft, previewWorkflow, validateWorkflowDefinition, WorkflowVersionRepository, type WorkflowPreview, type WorkflowReferences } from "../ai/workflow";
import { WorkflowActivationError, WorkflowActivationService } from "../ai/workflow-activation";
import { WorkflowInstructionHold } from "../ai/workflow-instructions";
import { buildReplyDraftInput, draftAiReply } from "../ai/reply-draft";
import { TEMPLATE_DEFAULTS, seedStarterTemplates, seedProcessTemplate, PROCESS_TEMPLATES, type ProcessTemplateId } from "../db/seed";
import { processEmail } from "../pipeline";
import { makeTextPdf } from "../simulation/pdfFactory";
import { avatar, layout } from "./views";
import { authMiddleware, clearSessionCookie, csrfCheck, isPlatformOperator, loginAttempt, parseCookies, requireLogin, requirePlatformAdmin, requirePlatformOwner, requireRole, sessionCookie } from "./auth";
import { log } from "../util/log";
import type { OnceResult } from "../util/once";
import { hashPassword, verifyPassword } from "../util/password";
import { normalizeUsername, USERNAME_RE } from "../util/username";
import { gmailRedirectUri, publicOrigin } from "./oauth";
import { platformPage, suspendedPage } from "./platform";
import { LoginThrottle, RateWindow, SendGuard } from "./throttle";
import { WEBHOOK_PATH_PREFIX, ingestWebhook, redactIngestKey } from "./webhook";
import { envInt } from "../util/envnum";
import { emailBanner, organizationName, organizationSender, organizationTheme, organizationSignature, formatSignatureHtml, formatSignatureText, bodyAlreadySigned, setOrgSetting } from "../branding";
import type { PackFile } from "../pack";
import { deliverWithLedger, MailDeliveryUnavailableError, blockedDeliveryMessage, type DeliveryOutcome } from "../delivery/ledger";
import {
  desktopMailboxStartPath,
  hasDesktopStartMarker,
  isDesktopChallenge,
  isDesktopState,
  isDesktopVerifier,
  isSafeDesktopOrigin,
  parseDesktopMailboxStartPath,
  parseDesktopStartQuery,
} from "../util/desktop-auth";

export interface WebDeps {
  repo: Repo;
  ctx: PipelineContext; // reuse the pipeline's sender/vision adapters
  /** Per-organization "Sync now": this administrator's own mailbox only. */
  organizationSync?: (organizationId: number) => Promise<OnceResult<Error | null> & { outcome?: string }>;
  /** Per-organization deep backfill: this administrator's own mailbox only. */
  organizationBackfill?: (organizationId: number, days: number) => Promise<OnceResult<Error | null>>;
  /** Per-organization connectivity test: this administrator's own mailbox only. */
  organizationConnectionTest?: (organizationId: number) => Promise<{ ok: boolean; error: Error | null; messageCount: number }>;
  /** Per-organization mailbox verification (needs_verification → connected):
   *  the full Google identity + scope check for THIS administrator's own
   *  mailbox only. Injected so tests never reach a provider. */
  organizationConnectionVerify?: (organizationId: number, actor: string) => Promise<MailboxVerifyResult>;
  /** Injectable Gmail profile call for local OAuth/Gmail sandbox tests. */
  gmailProfileVerifier?: (input: { address: string; clientId: string; clientSecret: string; refreshToken: string; accessToken: string }) => Promise<{ emailAddress: string; messagesTotal: number }>;
  /** True when the running process has live environment Gmail credentials. */
  gmailConfigured?: boolean;
  gmailAddress?: string;
}

export function createApp(deps: WebDeps): Express {
  const { repo, ctx, gmailConfigured } = deps;
  const app = express();
  const organizationId = (req?: Request): number => req?.staff?.organization_id ?? 1;
  /** The acting staff member's own tenant — the only one configuration writes may touch. */
  const ownOrganizationId = (req: Request): number => organizationId(req);
  const workflowReferencesFor = (orgId: number): WorkflowReferences => {
    const caseTypes = repo.listCaseTypes(orgId);
    return {
      caseTypeCodes: caseTypes.map((type) => type.code),
      categoryKeys: repo.listEmailCategories(orgId).map((category) => category.key),
      queueKeys: [...new Set([...QUEUES.map((queue) => queue.key), ...caseTypes.flatMap((type) => (type.queues ?? []).map((queue) => queue.id))])],
      stageKeys: [...new Set([...LIFECYCLE_ORDER, ...caseTypes.flatMap((type) => (type.stages ?? []).map((stage) => stage.id))])],
      staffIds: repo.listStaff(orgId).filter((member) => member.active === 1).map((member) => member.id),
      templateKeys: repo.listTemplates(orgId).map((template) => template.key),
      documentKeys: [...new Set(caseTypes.flatMap((type) => repo.listDocumentDefinitions(type.id).map((definition) => definition.key)))],
      // Reminder dates are not configured as a typed tenant-owned reference, so
      // the AI draft is not permitted to invent a reminder action.
      reminderKeys: [],
    };
  };
  const instName = (req?: Request): string => organizationName(repo, organizationId(req));
  // PPR P1-5: every outgoing send carries the organization's sender identity
  // (From display name / Reply-To) — one wrapper so no send path can forget it.
  const sendOrgMail = (
    a: { id: number; email_address: string; thread_id: string; organization_id?: number | null },
    subject: string,
    body: string,
    extras: { banner?: { mime: string; base64: string } | null; attachments?: Array<{ filename: string; mimeType: string; content: Buffer }> },
    delivery: { idempotencyKey: string; actor: string; outboxId?: number | null }
  ): Promise<DeliveryOutcome> => {
    const orgId = a.organization_id;
    if (orgId === undefined || orgId === null) throw new MailDeliveryUnavailableError();
    if (repo.isOrganizationSuspended(orgId)) {
      throw new MailDeliveryUnavailableError("This workspace is suspended — no mail can be sent.");
    }
    if (!senderDeliversFor(ctx.adapters.sender, orgId)) throw new MailDeliveryUnavailableError();
    const sig = organizationSignature(repo, orgId);
    const inst = organizationName(repo, orgId);
    const signatureText = formatSignatureText(sig, inst);
    const signatureHtml = formatSignatureHtml(sig, inst);
    // Avoid double-appending if the template already ends with a signature-like block.
    // BUG-16: one shared rule for "already signed", so both MIME paths agree
    // and a body that merely mentions the signer no longer suppresses it.
    const alreadySigned = bodyAlreadySigned(body, signatureText);
    // When a banner is present the MIME path is HTML+plain; put the pretty signature
    // only in HTML (signatureHtml) and keep plain body clean for the text part via extras.
    const useHtmlBanner = extras.banner != null && extras.banner !== undefined;
    const bodyWithSig = signatureText && !alreadySigned && !useHtmlBanner ? body + signatureText : body;
    // Every staff send goes through the delivery-intent ledger: an intent row
    // is written before the provider call, definitive refusals are released
    // for retry, and acceptance-unknown outcomes are HELD for a human — never
    // blindly resent.
    return deliverWithLedger({
      repo,
      sender: ctx.adapters.sender,
      organizationId: orgId,
      applicantId: a.id,
      to: a.email_address,
      subject,
      body: bodyWithSig,
      threadId: a.thread_id,
      extras: {
        organizationId: orgId,
        ...organizationSender(repo, orgId),
        ...extras,
        ...(signatureHtml && !alreadySigned ? { signatureHtml } : {}),
        ...(signatureText && !alreadySigned ? { signatureText } : {}),
      },
      actorKind: "staff",
      actorRef: delivery.actor,
      idempotencyKey: delivery.idempotencyKey,
      outboxId: delivery.outboxId ?? null,
    });
  };
  const authName = (): string => repo.getOrganization(1)?.name?.trim() || organizationName(repo, 1);

  app.disable("x-powered-by");
  // Behind any reverse proxy (the preview environment included) req.ip is the
  // proxy's address unless this is set — which makes every per-IP rate
  // limiter a single global counter for ALL users. Opt in via TRUST_PROXY=1.
  if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
  // A webhook POST is parsed by the ingest route itself, under a cap measured in
  // tens of kilobytes rather than megabytes: an unauthenticated caller must not
  // be able to hand the process a 2 MB document to parse before anyone has
  // decided whether its key is even valid. The console forms keep their limits.
  const ingestPayloadLimit = envInt(process.env.WEBHOOK_MAX_PAYLOAD_BYTES, 65_536);
  // Case-insensitive because Express matches routes case-insensitively: a caller
  // reaching /API/V1/ingest/... must not be handed back to the 2 MB global parser
  // (which is both a looser cap and a path where an oversized body escapes this
  // endpoint's own 413 answer).
  const ingestPrefix = WEBHOOK_PATH_PREFIX.toLowerCase();
  const ownsOwnBody = (req: Request): boolean => req.path.toLowerCase().startsWith(ingestPrefix);
  const ownsPaymentWebhook = (req: Request): boolean => {
    const p = req.path.toLowerCase();
    return p === "/billing/paystack/webhook" || p === "/billing/paystack/webhook/";
  };
  // Desktop POSTs have their own tiny JSON parser and failure throttle;
  // the console's much larger parsers must not run before that guard.
  const ownsDesktopPost = (req: Request): boolean => {
    const path = req.path.toLowerCase();
    return path === "/auth/desktop/exchange" || path === "/auth/desktop/browser-start";
  };
  const skipSpecializedBody = (handler: RequestHandler): RequestHandler =>
    ((req, res, next) => (ownsOwnBody(req) || ownsPaymentWebhook(req) || ownsDesktopPost(req) ? (next as () => void)() : handler(req, res, next))) as RequestHandler;
  app.use(skipSpecializedBody(express.urlencoded({ extended: true, limit: "2mb" })));
  app.use(skipSpecializedBody(express.json({ limit: "1mb" })));
  app.use(authMiddleware(repo));

  // SECURITY HEADERS: cheap, safe defaults. No CSP yet — the console uses
  // inline styles and the deployment may be embedded in a preview frame.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  /**
   * SUSPENSION: a suspended institution keeps its data and its administrator
   * can still sign in to see why, but the product itself is closed. Sessions
   * are purged when the operator suspends; this guard covers a browser that
   * was already open. Platform operators are exempt so they can investigate.
   */
  app.use((req, res, next) => {
    const staff = req.staff;
    // Platform OPERATORS are exempt — the same appointment the console's own
    // route guards accept (isPlatformOperator: the raw operator grant OR the
    // named head-office administrator). Checking only the raw grant locked a
    // named-head-office owner out of the console (and of /org/switch) in the
    // surviving-session window this guard exists for, while a raw-granted
    // colleague could investigate and restore the workspace.
    if (!staff || isPlatformOperator(staff)) return next();
    const organizationIdForStaff = staff.organization_id;
    if (!organizationIdForStaff) return next();
    const path = req.path.toLowerCase();
    const exempt = path === "/logout" || path === "/login" || path === "/reset-password"
      || path === "/healthz" || path === "/theme" || path === "/billing"
      || path === "/auth/desktop/exchange"
      || path === "/billing/paystack/callback" || path.startsWith("/assets/");
    if (exempt) return next();
    let suspension: { suspendedAt: string | null; reason: string | null };
    try {
      suspension = repo.organizationSuspension(organizationIdForStaff);
    } catch {
      return next(); // a database problem must not masquerade as a suspension
    }
    if (!suspension.suspendedAt) return next();
    res.setHeader("Cache-Control", "no-store");
    res.status(403).type("html").send(suspendedPage(
      organizationName(repo, organizationIdForStaff),
      suspension.reason,
      req.theme,
      req.csrfToken ?? "",
      req.mode,
    ));
  });

  mountBillingRoutes(app, repo);

  const c = (req: Request) => ({
    repo,
    user: req.staff!,
    unread: repo.unreadCount(req.staff!.id, req.staff!.demo, repo.caseScopeFor(req.staff!)),
    csrf: req.csrfToken ?? "",
    theme: req.theme,
    mode: req.mode,
    institution: instName(req),
    brand: repo.getOrganization(organizationId(req)) ? {
      ...organizationTheme(repo, organizationId(req)),
      logo: repo.getOrganization(organizationId(req))!.logo,
      // The splash tagline is part of the workspace's own identity: it is the
      // organization's setting, and a tenant that has not written one shows none.
      tagline: repo.getOrganizationSetting(organizationId(req), "splash_tagline", ""),
    } : undefined,
    // Live mail exists when ANY organization has its own complete connection.
    // The per-organization state is read on the page that belongs to it.
    gmailConfigured: Boolean(gmailConfigured) || repo.listMailConnections().some((connection) =>
      connection.disabled !== "1" && connection.address.trim() && connection.client_id.trim()
      && connection.refresh_token.trim() && (connection.client_secret.trim() || process.env.GOOGLE_CLIENT_SECRET || process.env.GMAIL_OAUTH_CLIENT_SECRET)
    ),
    gmailAddress: deps.gmailAddress,
    // Honesty about delivery: MockSender records, GmailSender sends. Anything
    // that cannot state it delivers raises the banner, exactly like the send
    // paths that refuse to record a delivery.
    mailDelivers: ctx.adapters?.sender?.delivers === true,
    // Dashboard copy is workspace-specific even though the console-wide banner
    // above intentionally uses the installation-wide sender capability.
    workspaceMailDelivers: ctx.adapters?.sender ? senderDeliversFor(ctx.adapters.sender, organizationId(req)) : false,
    // Credential presence and call authorization are separate statuses. A key
    // never bypasses the owner-approved runtime policy or the trusted registry.
    geminiAvailable: geminiCredentials() !== null,
    geminiVisionEnabled: Boolean(ctx.adapters.aiRuntime?.config.enabled && ctx.adapters.aiRuntime.providers.has("gemini") && ctx.adapters.aiRuntime.config.policy.tasks.extract_unresolved_fields?.provider === "gemini"),
    aiVisionEnabled: Boolean(ctx.adapters.aiRuntime?.config.enabled && ctx.adapters.aiRuntime.config.policy.tasks.extract_unresolved_fields && ctx.adapters.aiRuntime.providers.has(ctx.adapters.aiRuntime.config.policy.tasks.extract_unresolved_fields.provider)),
    aiVisionProvider: ctx.adapters.aiRuntime?.config.policy.tasks.extract_unresolved_fields?.provider ?? null,
    geminiClassifierEnabled: Boolean(ctx.adapters.aiRuntime?.config.enabled && ctx.adapters.aiRuntime.providers.has("gemini") && ctx.adapters.aiRuntime.config.policy.tasks.classify_intent?.provider === "gemini"),
    aiClassifierEnabled: Boolean(ctx.adapters.aiRuntime?.config.enabled && ctx.adapters.aiRuntime.config.policy.tasks.classify_intent && ctx.adapters.aiRuntime.providers.has(ctx.adapters.aiRuntime.config.policy.tasks.classify_intent.provider)),
    aiClassifierProvider: ctx.adapters.aiRuntime?.config.policy.tasks.classify_intent?.provider ?? null,
    aiReplyEnabled: Boolean(ctx.adapters.aiRuntime?.config.enabled && ctx.adapters.aiRuntime.config.policy.tasks.draft_reply && ctx.adapters.aiRuntime.providers.has(ctx.adapters.aiRuntime.config.policy.tasks.draft_reply.provider)),
    aiProviderLabel: (() => {
      const provider = ctx.adapters.aiRuntime?.config.policy.tasks.draft_reply?.provider;
      if (!provider) return "not configured";
      return provider === "gemini" || provider === "groq" ? provider : `FAKE PROVIDER (${provider})`;
    })(),
    googleEmail: repo.getGoogleEmailForStaff(req.staff!.id),
  });

  const settingsBack = (message: string) => `/settings?msg=${encodeURIComponent(message)}#connections`;
  const requireCase = (req: Request, res: Response, id: number): ApplicantRow | null => {
    const row = repo.getCase(id);
    if (!row || !repo.applicantVisibleTo(req.staff!, row)) { res.status(404).send("Case not found."); return null; }
    return row;
  };

  const backToCase = (id: string | number, msg: string) => `/case/${id}?msg=${encodeURIComponent(msg)}`;

  /** Staff action helper: stops the SLA clock + audits. */
  const staffAction = (req: Request, applicantId: number, event: string, detail: string) => {
    const a = repo.getApplicant(applicantId);
    if (a && a.sla_due_at && !a.sla_handled_at) {
      repo.updateApplicant(applicantId, { sla_handled_at: new Date().toISOString() });
    }
    repo.audit(applicantId, req.staff!.username, event, detail);
  };

  // ── Auth ─────────────────────────────────────────────────────────────────

  // Organization-neutral SVG identity assets, served once and cached.
  // Page shells render the token-aware monogram inline; these URLs remain for
  // integrations and legacy asset slots without a baked PNG dependency.
  app.get("/assets/logo", (_req, res) => {
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(Buffer.from(LOGO_BASE64, "base64"));
  });
  app.get("/assets/logo-white", (_req, res) => {
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(Buffer.from(LOGO_WHITE_BASE64, "base64"));
  });

  // Browser-tab mark: the ARS SVG; organization logos remain stored on their organization row.
  app.get("/assets/favicon", (_req, res) => {
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=604800");
    res.send(Buffer.from(FAVICON_BASE64, "base64"));
  });

  // Self-hosted typefaces (no CDN): Manrope variable font for the full interface.
  // BUG-14: the Instrument Serif faces were removed with the redesign; their
  // @font-face rules are gone, so shipping the blobs and answering two routes
  // nobody can reach any more was dead weight.
  const fontRoutes: Array<[string, string]> = [
    ["/assets/fonts/manrope.woff2", FONT_MANROPE_WOFF2],
    // Geist + Geist Mono carry the register redesign (OFL, self-hosted).
    ["/assets/fonts/geist.woff2", FONT_GEIST_WOFF2],
    ["/assets/fonts/geist-mono.woff2", FONT_GEIST_MONO_WOFF2],
  ];
  for (const [path, b64] of fontRoutes) {
    app.get(path, (_req, res) => {
      res.setHeader("Content-Type", "font/woff2");
      res.setHeader("Cache-Control", "public, max-age=604800");
      res.send(Buffer.from(b64, "base64"));
    });
  }

  /** Current email banner (used by the Configuration preview). */
  app.get("/assets/email-banner", requireLogin, (req, res) => {
    const b = emailBanner(repo, organizationId(req));
    if (!b) return res.status(404).send("No banner configured.");
    res.setHeader("Content-Type", b.mime);
    res.setHeader("Cache-Control", "no-store");
    res.send(Buffer.from(b.base64, "base64"));
  });

  /** Replace the email banner — raw image bytes in the request body. */
  app.post(
    "/config/branding/banner",
    requireLogin,
    requireRole("admin"),
    csrfCheck,
    express.raw({ type: ["image/jpeg", "image/png"], limit: "8mb" }), // phone photos run 3–8 MB
    (req, res) => {
      const back = (m: string) => `/config?tab=replies&msg=${encodeURIComponent(m)}#branding`;
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length < 1024) return res.redirect(back("Banner image missing or too small."));
      if (buf.length > 900 * 1024) return res.redirect(back("Banner too large — keep it under 900 KB."));
      // Trust the BYTES, not the Content-Type header: JPEG/PNG magic only.
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.subarray(4, 8).toString("hex") === "0d0a1a0a";
      if (!isJpeg && !isPng) return res.redirect(back("That file is not a JPEG or PNG image — banner unchanged."));
      const mime = isPng ? "image/png" : "image/jpeg";
      // Scoped to the acting organization: an installation-global banner would
      // end up on every other tenant's mail (BUG-10).
      const bannerOrg = ownOrganizationId(req);
      setOrgSetting(repo, "email_banner", bannerOrg, buf.toString("base64"));
      setOrgSetting(repo, "email_banner_mime", bannerOrg, mime);
      repo.audit(null, req.staff!.username, "email_banner_changed", `${(buf.length / 1024).toFixed(0)} KB ${mime}`);
      res.redirect(back("Email banner updated — every outgoing email now carries it."));
    }
  );

  app.post("/config/branding/signature", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const fields = ["signature_name", "signature_title", "signature_phone", "signature_line"] as const;
    const signatureOrg = ownOrganizationId(req);
    for (const key of fields) {
      const val = String(req.body[key] ?? "").trim().slice(0, 200);
      setOrgSetting(repo, key, signatureOrg, val);
    }
    repo.audit(null, req.staff!.username, "email_signature_changed", "signature fields updated");
    res.redirect(`/config?msg=${encodeURIComponent("Email signature saved.")}#signature`);
  });

  app.post("/config/classifier-prompt", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const prompt = String(req.body.classifier_prompt ?? "").trim().slice(0, 4000);
    setOrgSetting(repo, "classifier_prompt", ownOrganizationId(req), prompt);
    repo.audit(null, req.staff!.username, "classifier_prompt_changed", prompt ? `${prompt.length} chars` : "cleared");
    res.redirect(`/config?msg=${encodeURIComponent(prompt ? "Classifier guidance saved." : "Classifier guidance cleared.")}#classifier`);
  });

  /** Organization-owned logo upload; the bytes are stored in the tenant row,
   * never read from a bundled institution asset. */
  app.post(
    "/config/organization/logo",
    requireLogin,
    requireRole("admin"),
    csrfCheck,
    express.raw({ type: ["image/jpeg", "image/png", "image/svg+xml"], limit: "2mb" }),
    (req, res) => {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length < 16) return res.status(400).send("Logo missing");
      const png = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.subarray(4, 8).toString("hex") === "0d0a1a0a";
      const jpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const svg = String(buf.subarray(0, 256)).trimStart().startsWith("<svg");
      if (!png && !jpg && !svg) return res.status(415).send("Logo must be PNG, JPEG or SVG");
      repo.updateOrganization(organizationId(req), { logo: `data:${png ? "image/png" : jpg ? "image/jpeg" : "image/svg+xml"};base64,${buf.toString("base64")}` });
      repo.audit(null, req.staff!.username, "organization_logo_changed", `${buf.length} bytes`);
      res.status(204).end();
    }
  );

  // OR-1: on a fresh install the whole console reduces to one screen — the
  // first-run setup where the owner creates their own admin account.
  const setupTokens = new Map<string, number>(); // one-time token -> expiry (epoch ms)
  const newSetupToken = (): string => {
    const t = crypto.randomBytes(16).toString("hex");
    setupTokens.set(t, Date.now() + 10 * 60_000);
    for (const [k, exp] of setupTokens) if (exp < Date.now()) setupTokens.delete(k);
    return t;
  };
  const setNoStore = (res: Response): void => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  };

  app.use((req, res, next) => {
    const publicSignup = ["/signup", "/auth/google/signup", "/auth/google/callback", "/auth/desktop/exchange"].includes(req.path);
    // Staff sign-in stays reachable even before first-run setup is finished:
    // a fresh install must never assume every visitor is the person creating
    // the administrator account. Everything else funnels to /setup until the
    // first staff account exists.
    const staffSignIn = ["/login", "/reset-password", "/auth/google"].includes(req.path);
    if (repo.staffCount() === 0 && req.path !== "/setup" && !publicSignup && !staffSignIn && req.path !== "/healthz" && req.path !== "/theme" && !ownsOwnBody(req)) {
      res.redirect("/setup");
      return;
    }
    next();
  });

  app.get("/setup", (req, res) => {
    if (repo.staffCount() > 0) {
      res.redirect(`/login?msg=${encodeURIComponent("Setup is already complete. Sign in with your account.")}`);
      return;
    }
    setNoStore(res);
    res.send(setupPage(newSetupToken(), undefined, req.theme, authName(), req.mode));
  });

  app.post("/setup", (req, res) => {
    if (repo.staffCount() > 0) {
      // Setup may have succeeded even if the browser lost its session cookie or
      // a double-submit raced the first POST. Never create another admin here;
      // guide the owner to sign in instead of showing a confusing 404.
      res.redirect(`/login?msg=${encodeURIComponent("Setup is already complete. Sign in with your account.")}`);
      return;
    }
    const fail = (msg: string) => {
      setNoStore(res);
      return res.status(200).send(setupPage(newSetupToken(), msg, req.theme, authName(), req.mode));
    };
    const token = String(req.body._setup ?? "");
    const exp = setupTokens.get(token);
    setupTokens.delete(token);
    if (!exp || exp < Date.now()) return fail("That setup link expired — reload the page and try again.");
    // M-2: one shared rule — normalizeUsername() + USERNAME_RE — used by
    // /setup, /staff/add and /account/username alike.
    const organizationName = String(req.body.organization_name ?? "").trim();
    if (organizationName.length < 2 || organizationName.length > 120) return fail("Organization name must be 2–120 characters.");
    const username = normalizeUsername(req.body.username);
    const displayName = String(req.body.display_name ?? "").trim();
    const password = String(req.body.password ?? "");
    const confirm = String(req.body.confirm ?? "");
    if (!displayName) return fail("Please enter your name.");
    if (!USERNAME_RE.test(username)) return fail("Username: 2-32 characters — letters, digits, dots, dashes.");
    if (password.length < 8) return fail("Password must be at least 8 characters.");
    if (password !== confirm) return fail("The passwords do not match.");
    if (repo.getStaffByUsername(username)) return fail("That username is already taken.");
    const session = repo.db.transaction(() => {
      if (repo.staffCount() !== 0) throw new Error("Setup was already completed");
      const organization = repo.createOrganization({ name: organizationName });
      // Neutral starter reply wording, owned by this organization and editable
      // or resettable afterwards. Without it no automated reply can render at
      // all — the pipeline would have nothing to say. Case types, checklists,
      // rules and files stay blank: those are the tenant's to describe.
      seedStarterTemplates(repo, organization.id);
      repo.createStaff(username, displayName, hashPassword(password), "admin", false, organization.id);
      const created = repo.getStaffByUsername(username)!;
      // The person who installs the product runs the installation: they get
      // the platform console. Later accounts never inherit this automatically.
      repo.setPlatformAdmin(created.id, true);
      repo.audit(null, username, "first_run_setup", "Blank organization and administrator created together (starter reply templates included)");
      return repo.createSession(created.id);
    })();
    res.setHeader("Set-Cookie", sessionCookie(session.token, 8 * 3600, secureCookies, partitionedCookies));
    res.redirect("/");
  });

  // The preview may be embedded cross-site. Secure cookie deployments can
  // opt into CHIPS partitioning so the session survives browsers that block
  // unpartitioned third-party cookies. Local HTTP keeps the Lax defaults.
  const secureCookies = process.env.COOKIE_SECURE === "1";
  const partitionedCookies = secureCookies && process.env.COOKIE_PARTITIONED === "1";

  // Login-CSRF tokens are one-time, server-side values in the form, not a
  // double-submit cookie. This avoids browsers/proxies dropping the CSRF cookie
  // in an embedded preview, while cross-site forms still cannot read the token.
  const loginCsrfTokens = new Map<string, { expiresAt: number; returnPath?: string }>();
  const newLoginCsrf = (returnPath?: string): string => {
    const token = crypto.randomBytes(24).toString("hex");
    loginCsrfTokens.set(token, { expiresAt: Date.now() + 10 * 60_000, returnPath });
    for (const [key, entry] of loginCsrfTokens) if (entry.expiresAt < Date.now()) loginCsrfTokens.delete(key);
    return token;
  };
  const takeLoginCsrf = (token: string): { expiresAt: number; returnPath?: string } | null => {
    const entry = loginCsrfTokens.get(token);
    loginCsrfTokens.delete(token);
    return entry && entry.expiresAt >= Date.now() ? entry : null;
  };
  const consumeLoginCsrf = (token: string): boolean => takeLoginCsrf(token) !== null;

  // Staff Google sign-in is an INSTALLATION-wide feature (it authenticates
  // staff into the service), so it reads the platform-owner tenant's client —
  // when that tenant exists. On a fresh install there is nobody to sign in yet.
  const platformConnection = () => (repo.getOrganization(1) ? repo.getMailConnection(1) : null);
  const googleClientId = () => process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_OAUTH_CLIENT_ID?.trim() || platformConnection()?.client_id.trim() || "";
  const googleClientSecret = () => process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || platformConnection()?.client_secret.trim() || "";
  const googleConfigured = () => Boolean(googleClientId() && googleClientSecret());
  const googleRedirectUri = (req: Request) => `${publicOrigin(repo, req.protocol, req.get("host") ?? "localhost")}/auth/google/callback`;
  /** Desktop-only origin check; ordinary web OAuth keeps its existing rules. */
  const desktopOriginForRequest = (req: Request): string | null => {
    const origin = publicOrigin(repo, req.protocol, req.get("host") ?? "localhost");
    return isSafeDesktopOrigin(origin, process.env.ARS_ALLOW_INSECURE_DEVELOPMENT === "1") ? origin : null;
  };
  const OAUTH_BROWSER_COOKIE = "oauth_browser";
  const oauthBrowserToken = (req: Request, res: Response): string => {
    const existing = parseCookies(req.headers.cookie)[OAUTH_BROWSER_COOKIE] ?? "";
    if (/^[a-f0-9]{64}$/i.test(existing)) return existing;
    const token = crypto.randomBytes(32).toString("hex");
    const site = secureCookies
      ? `SameSite=None; Secure;${partitionedCookies ? " Partitioned;" : ""}`
      : "SameSite=Lax;";
    res.append("Set-Cookie", `${OAUTH_BROWSER_COOKIE}=${token}; Path=/; HttpOnly; ${site} Max-Age=${30 * 86400}`);
    return token;
  };
  const desktopReturnLocation = (
    purpose: DesktopHandoffPurpose,
    staffId: number,
    browserSessionToken: string,
    state: string,
    challenge: string,
    origin: string,
    organizationId: number | null,
  ): string => {
    const code = repo.issueDesktopHandoff({ staffId, sessionToken: browserSessionToken, purpose, state, challenge, origin, organizationId });
    // State and the single-use code cross the deep link. The browser session
    // id and PKCE verifier never do; the verifier stays in desktop main.
    return `ars-desktop://auth/return?flow=${purpose}&state=${state}&code=${code}`;
  };
  const refuseDesktopStart = (res: Response, destination: string): void => {
    repo.audit(null, "system", "desktop_oauth_start_refused", "reason=invalid_binding");
    setNoStore(res);
    res.redirect(destination);
  };
  const startGoogleIdentityFlow = (
    req: Request,
    res: Response,
    purpose: "google_login" | "google_link" | "google_signup",
  ): void => {
    if (!googleConfigured()) {
      res.redirect("/login?msg=" + encodeURIComponent("Google sign-in is not configured — ask your admin to set GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET."));
      return;
    }
    const markedDesktop = hasDesktopStartMarker(req.query);
    const desktopBinding = markedDesktop ? parseDesktopStartQuery(req.query, "signin") : null;
    const desktopOrigin = desktopBinding ? desktopOriginForRequest(req) : null;
    if (markedDesktop && (!desktopBinding || !desktopOrigin || purpose !== "google_login")) {
      refuseDesktopStart(res, "/login?msg=" + encodeURIComponent("This desktop sign-in link is invalid. Start again from the desktop app."));
      return;
    }
    const state = desktopBinding?.state ?? crypto.randomBytes(32).toString("hex");
    const browserToken = oauthBrowserToken(req, res);
    const staffId = purpose === "google_link" ? req.staff?.id ?? null : null;
    if (purpose === "google_link" && staffId === null) {
      res.redirect("/login");
      return;
    }
    repo.createOAuthTransaction({
      state,
      browserToken,
      purpose,
      staffId,
      // Sign-in and staff-linking authenticate a PERSON, not a mailbox: there
      // is no customer connection to bind them to, so they carry no tenant.
      organizationId: null,
      desktopReturn: desktopBinding !== null,
      desktopChallenge: desktopBinding?.challenge,
      desktopOrigin: desktopOrigin ?? undefined,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", googleClientId());
    url.searchParams.set("redirect_uri", googleRedirectUri(req));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("prompt", "select_account");
    res.redirect(url.toString());
  };

  app.get("/login", (req, res) => {
    // Staff sign-in renders even before first-run setup completes: a fresh
    // install must not assume every visitor is creating the administrator.
    // (The setup screen stays one click away from here, and vice versa.)
    setNoStore(res);
    const returnPath = parseDesktopMailboxStartPath(req.query.next) ?? undefined;
    res.send(loginPage(undefined, req.theme, authName(), newLoginCsrf(returnPath), req.query.msg ? String(req.query.msg) : undefined, googleConfigured(), req.mode));
  });

  /** Theme toggle — public visitors may set their own preference, but an
   * authenticated POST must carry the same session CSRF token as other writes. */
  app.post("/theme", (req, res, next) => {
    if (req.staff) return csrfCheck(req, res, next);
    next();
  }, (req, res) => {
    // A mode dot names its appearance directly (obsidian/ember/paper, plus
    // legacy light/dark); a bare post keeps the historic toggle behaviour.
    const requested = String(req.body?.theme ?? "");
    const modeValues = ["obsidian", "ember", "paper"] as const;
    const next = (modeValues as readonly string[]).includes(requested)
      ? requested
      : requested === "dark" || requested === "light"
        ? requested
        : req.theme === "dark" ? "light" : "dark";
    res.setHeader("Set-Cookie", `theme=${next}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 86400}`);
    // Redirect back to where the toggle was pressed — but ONLY to a relative
    // path on this host. The raw Referer was an open redirect: any external
    // URL a visitor came from would be sent straight back to the client.
    const back = req.get("referer") ?? "";
    let target = "/";
    try {
      const url = new URL(back);
      if (url.origin === `${req.protocol}://${req.get("host")}` && url.pathname.startsWith("/") && !url.pathname.startsWith("//")) {
        target = url.pathname;
      }
    } catch {
      /* not a URL → stay on "/" */
    }
    res.redirect(target);
  });

  // Failed-logins-only limiter: 10 failures per IP per minute blocks further
  // attempts. Only FAILURES count, so legitimate users are never locked out
  // by normal use. Time-based expiry + oldest-first eviction above the entry
  // cap — never a bulk clear (see src/web/throttle.ts).
  const loginFails = new LoginThrottle();
  const loginBlocked = (ip: string): boolean => !loginFails.allowed(ip);
  const loginRecordFail = (ip: string): void => {
    loginFails.recordFail(ip);
  };

  app.post("/login", (req, res) => {
    const ip = req.ip ?? "?";
    if (loginBlocked(ip)) {
      setNoStore(res);
      res.status(429).send(loginPage("Too many failed sign-ins from this address — please wait a minute.", req.theme, authName(), newLoginCsrf(), undefined, googleConfigured(), req.mode));
      return;
    }
    // The one-time form token is checked server-side. Multiple open login tabs
    // remain valid independently; missing/expired/forged tokens fail closed.
    const provided = String(req.body._lcsrf ?? "");
    const loginCsrf = takeLoginCsrf(provided);
    if (!loginCsrf) {
      setNoStore(res);
      res.status(403).send(loginPage("That sign-in page expired — please try again.", req.theme, authName(), newLoginCsrf(), undefined, googleConfigured(), req.mode));
      return;
    }
    const returnPath = loginCsrf.returnPath;
    const staff = loginAttempt(repo, String(req.body.username ?? ""), String(req.body.password ?? ""));
    if (!staff) {
      loginRecordFail(ip);
      setNoStore(res);
      res.status(401).send(loginPage("Invalid username or password.", req.theme, authName(), newLoginCsrf(returnPath), undefined, googleConfigured(), req.mode));
      return;
    }
    const signedIn = repo.getStaff(staff.id);
    const suspension = repo.organizationSuspension(signedIn?.organization_id ?? 1);
    if (suspension.suspendedAt) {
      setNoStore(res);
      res.status(403).send(loginPage(
        "This workspace is suspended. Contact your platform operator to restore access.",
        req.theme, authName(), newLoginCsrf(returnPath), undefined, googleConfigured(), req.mode));
      return;
    }
    const session = repo.createSession(staff.id);
    repo.audit(null, staff.username, "staff_login", "");
    res.setHeader("Set-Cookie", sessionCookie(session.token, 8 * 3600, secureCookies, partitionedCookies));
    res.redirect(returnPath ?? "/");
  });

  // Google identity login is deliberately separate from Gmail authorization.
  // Sign-in requests only OpenID profile scopes and never touches Gmail secrets.
  app.get("/signup", (_req, res) => {
    setNoStore(res);
    if (!googleConfigured()) return res.status(503).send("Customer signup is unavailable until the operator configures Google sign-in.");
    return res.redirect("/auth/google/signup");
  });
  app.get("/auth/google/signup", (req, res) => startGoogleIdentityFlow(req, res, "google_signup"));
  app.get("/auth/google", (req, res) => startGoogleIdentityFlow(req, res, "google_login"));

  app.get("/auth/google/callback", async (req, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const browserToken = parseCookies(req.headers.cookie)[OAUTH_BROWSER_COOKIE] ?? "";
    const transaction = repo.consumeOAuthTransaction({
      state,
      browserToken,
      staffId: req.staff?.id ?? null,
    });
    if (!transaction || (transaction.purpose !== "google_login" && transaction.purpose !== "google_link" && transaction.purpose !== "google_signup")) {
      return res.redirect("/login?msg=" + encodeURIComponent("Google sign-in could not be verified. Please start again."));
    }
    const desktopChallenge = transaction.desktopChallenge ?? "";
    const desktopOrigin = transaction.desktopOrigin ?? "";
    if (transaction.desktopReturn && (!isDesktopState(state) || !isDesktopChallenge(desktopChallenge)
      || !desktopOrigin || desktopOriginForRequest(req) !== desktopOrigin)) {
      repo.audit(null, "system", "desktop_oauth_callback_refused", "reason=invalid_binding");
      return res.redirect("/login?msg=" + encodeURIComponent("This desktop sign-in return is invalid. Start again from the desktop app."));
    }
    if (transaction.purpose === "google_link" && (!req.staff || transaction.staffId !== req.staff.id)) {
      return res.redirect("/login?msg=" + encodeURIComponent("Your sign-in session changed. Please start Google linking again."));
    }
    if (req.query.error) return res.redirect("/login?msg=" + encodeURIComponent("Google sign-in was cancelled or denied."));
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!code || code.length > 2048) return res.redirect("/login?msg=" + encodeURIComponent("Google did not return a valid authorization code."));

    try {
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: googleClientId(),
          client_secret: googleClientSecret(),
          redirect_uri: googleRedirectUri(req),
          grant_type: "authorization_code",
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const token = await tokenRes.json() as { access_token?: string; error?: string };
      if (!tokenRes.ok || !token.access_token) {
        log(`google_identity_token_exchange_failed status=${tokenRes.status}`, "warn");
        return res.redirect("/login?msg=" + encodeURIComponent("Google sign-in could not be completed. Please try again."));
      }
      const identityRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${token.access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      const identity = await identityRes.json() as {
        sub?: string; email?: string; email_verified?: boolean; name?: string;
      };
      if (!identityRes.ok || !identity.sub || !identity.email || identity.email_verified !== true) {
        return res.redirect("/login?msg=" + encodeURIComponent("Google did not provide a verified identity."));
      }
      const email = identity.email.trim().toLowerCase();
      const sub = identity.sub.trim();
      const allowedDomain = process.env.GOOGLE_ALLOWED_DOMAIN?.trim().toLowerCase();
      if (allowedDomain && email.split("@").at(-1) !== allowedDomain) {
        return res.redirect("/login?msg=" + encodeURIComponent("Your Google account domain is not allowed."));
      }

      if (transaction.purpose === "google_link") {
        try {
          repo.linkGoogleAccount(transaction.staffId!, email, sub);
        } catch (error) {
          const message = error instanceof Error && error.message.includes("already linked")
            ? "This Google account is already linked to another staff account."
            : "Google account could not be linked. Please contact an administrator.";
          return res.redirect("/account?msg=" + encodeURIComponent(message));
        }
        repo.audit(null, req.staff!.username, "google_account_linked", "verified Google identity linked");
        return res.redirect("/account?msg=" + encodeURIComponent("Google account linked successfully."));
      }

      if (transaction.purpose === "google_signup") {
        const session = repo.createGoogleSignup({
          sub, email, displayName: identity.name ?? "",
          passwordHash: hashPassword(crypto.randomBytes(32).toString("hex")),
        });
        res.setHeader("Set-Cookie", sessionCookie(session.token, 8 * 3600, secureCookies, partitionedCookies));
        return res.redirect("/");
      }
      const staff = repo.getStaffByGoogleSub(sub);
      if (!staff) return res.redirect("/login?msg=" + encodeURIComponent("No staff account is linked to this Google identity. Ask your administrator to link it."));
      if (staff.google_email?.toLowerCase() !== email) {
        try { repo.linkGoogleAccount(staff.id, email, sub); }
        catch { return res.redirect("/login?msg=" + encodeURIComponent("Google account details could not be verified against your staff account.")); }
      }
      const suspension = repo.organizationSuspension(staff.organization_id ?? 1);
      if (suspension.suspendedAt) {
        return res.redirect("/login?msg=" + encodeURIComponent("This workspace is suspended. Contact your platform operator to restore access."));
      }
      const session = repo.createSession(staff.id);
      const destination = transaction.desktopReturn
        ? desktopReturnLocation("signin", staff.id, session.token, state, desktopChallenge, desktopOrigin, null)
        : "/";
      repo.audit(null, staff.username, "google_login", "verified Google identity");
      res.setHeader("Set-Cookie", sessionCookie(session.token, 8 * 3600, secureCookies, partitionedCookies));
      if (transaction.desktopReturn) setNoStore(res);
      return res.redirect(destination);
    } catch (error) {
      log(`google_identity_callback_failed error=${error instanceof Error ? error.name : "unknown"}`, "error");
      return res.redirect("/login?msg=" + encodeURIComponent("Google sign-in could not be completed. Please try again."));
    }
  });

  // Dedicated desktop-code exchange. The raw code is accepted only in this
  // small POST body, never in this route's URL. Every non-throttled refusal
  // has the same status and body; successes create a distinct desktop session.
  const desktopExchangeFails = new LoginThrottle({ windowMs: 10 * 60_000, maxFails: 5 });
  const DESKTOP_EXCHANGE_GENERIC = "This desktop return could not be verified. Start the Google flow again.";
  const refuseDesktopExchange = (req: Request, res: Response, status = 401, recordFailure = true, reason = "rejected"): Response => {
    if (recordFailure) desktopExchangeFails.recordFail(req.ip ?? "?");
    try {
      // One audit event per refused attempt, with fixed reason labels only.
      // Codes, state, verifiers, session ids, bodies and driver errors stay out.
      repo.audit(null, "system", "desktop_handoff_refused", `reason=${reason}`);
    } catch (error) {
      log(`desktop_handoff_audit_failed error=${error instanceof Error ? error.name : "unknown"}`, "warn");
    }
    setNoStore(res);
    return res.status(status).json({ ok: false, error: DESKTOP_EXCHANGE_GENERIC });
  };
  const desktopExchangeRate: RequestHandler = (req, res, next) => {
    setNoStore(res);
    if (!desktopExchangeFails.allowed(req.ip ?? "?")) {
      res.setHeader("Retry-After", "60");
      refuseDesktopExchange(req, res, 429, false, "throttled");
      return;
    }
    next();
  };
  const desktopExchangeJson = express.json({ limit: "4kb" });
  app.post("/auth/desktop/exchange", desktopExchangeRate, (req, res, next) => {
    desktopExchangeJson(req, res, (error?: unknown) => {
      if (error) { refuseDesktopExchange(req, res, 401, true, "invalid_json"); return; }
      next();
    });
  }, (req, res) => {
    const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : null;
    const keys = body ? Object.keys(body).sort() : [];
    const code = body?.code;
    const state = body?.state;
    const verifier = body?.verifier;
    const currentSession = body?.currentSession;
    const purpose = body?.purpose === "signin" || body?.purpose === "mailbox"
      ? body.purpose as DesktopHandoffPurpose
      : null;
    const serializedKeys = keys.join(",");
    const validKeys = serializedKeys === "code,purpose,state,verifier"
      || (purpose === "mailbox" && serializedKeys === "code,currentSession,purpose,state,verifier");
    const desktopOrigin = desktopOriginForRequest(req);
    if (!body || !validKeys || !purpose || !desktopOrigin
      || !isDesktopState(code) || !isDesktopState(state) || !isDesktopVerifier(verifier)
      || (purpose === "mailbox" ? !isDesktopState(currentSession) : currentSession !== undefined)) {
      return refuseDesktopExchange(req, res, 401, true, "invalid_request");
    }
    try {
      const exchanged = repo.exchangeDesktopHandoff({
        code, purpose, state, verifier, origin: desktopOrigin,
        currentSession: purpose === "mailbox" ? currentSession as string : null,
      });
      if (!exchanged) return refuseDesktopExchange(req, res, 401, true, "exchange_rejected");
      setNoStore(res);
      // Chromium owns storage only when this exact response is received by the
      // trusted main-process transport. JSON lets main match the cookie to the
      // newly created session before any cookie write occurs.
      res.setHeader("Set-Cookie", sessionCookie(exchanged.session.token, 8 * 3600, secureCookies, partitionedCookies));
      return res.json({
        ok: true,
        purpose: exchanged.purpose,
        staffId: exchanged.staff.id,
        organizationId: exchanged.organizationId,
        session: { token: exchanged.session.token, expiresAt: exchanged.session.expiresAt },
      });
    } catch (error) {
      // Name only: request bodies, codes, state, verifiers, session ids and
      // driver details are excluded from logs and from the generic response.
      log(`desktop_handoff_exchange_failed error=${error instanceof Error ? error.name : "unknown"}`, "warn");
      return refuseDesktopExchange(req, res, 401, true, "exchange_error");
    }
  });

  // Mailbox browser starts use a non-authenticating, single-use reference to
  // the expected DESKTOP staff/tenant. The browser must still log in as that
  // administrator; this endpoint never sets a cookie or returns a session id.
  app.post("/auth/desktop/browser-start", desktopExchangeRate, (req, res, next) => {
    desktopExchangeJson(req, res, (error?: unknown) => {
      if (error) { refuseDesktopExchange(req, res, 401, true, "invalid_start_json"); return; }
      next();
    });
  }, (req, res) => {
    const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
      ? req.body as Record<string, unknown> : null;
    const keys = body ? Object.keys(body).sort().join(",") : "";
    const origin = desktopOriginForRequest(req);
    if (!body || keys !== "challenge,currentSession,purpose,state" || body.purpose !== "mailbox"
      || !isDesktopState(body.currentSession) || !isDesktopState(body.state)
      || !isDesktopChallenge(body.challenge) || !origin) {
      return refuseDesktopExchange(req, res, 401, true, "invalid_start");
    }
    try {
      const ticket = repo.issueDesktopFlowTicket({
        currentSession: body.currentSession,
        purpose: "mailbox",
        state: body.state,
        challenge: body.challenge,
        origin,
      });
      setNoStore(res);
      return res.json({ ok: true, purpose: "mailbox", ticket });
    } catch (error) {
      log(`desktop_flow_ticket_failed error=${error instanceof Error ? error.name : "unknown"}`, "warn");
      return refuseDesktopExchange(req, res, 401, true, "start_rejected");
    }
  });

  // A real top-level Chromium request proves that the installed cookie was
  // accepted for the expected identity. It returns no session/CSRF material.
  app.get("/auth/desktop/session", requireLogin, (req, res) => {
    const purpose = req.query.purpose;
    const origin = desktopOriginForRequest(req);
    if (Object.keys(req.query).join(",") !== "purpose"
      || (purpose !== "signin" && purpose !== "mailbox") || !origin
      || (purpose === "mailbox" && req.staff!.role !== "admin")) {
      setNoStore(res);
      return res.status(403).json({ ok: false });
    }
    const organizationId = req.staff!.organization_id ?? null;
    if (organizationId === null || repo.organizationSuspension(organizationId).suspendedAt) {
      setNoStore(res);
      return res.status(403).json({ ok: false });
    }
    setNoStore(res);
    return res.json({ ok: true, purpose, staffId: req.staff!.id, organizationId });
  });

  app.post("/auth/google/link", requireLogin, csrfCheck, (req, res) => {
    startGoogleIdentityFlow(req, res, "google_link");
  });
  app.post("/auth/google/unlink", requireLogin, csrfCheck, (req,res)=>{ repo.unlinkGoogleAccount((req as any).staff.id); res.redirect("/account?msg="+encodeURIComponent("Google account unlinked.")); });

  // Logout mutates auth state, so it needs CSRF like every other mutation —
  // otherwise a cross-site 1-pixel form could sign staff out mid-crisis.
  app.post("/logout", csrfCheck, (req, res) => {
    if (req.sessionId) repo.deleteSession(req.sessionId);
    res.setHeader("Set-Cookie", clearSessionCookie(secureCookies, partitionedCookies));
    res.redirect("/login");
  });

  // ── Forgot password — one-time code issued by an admin ─────────────────
  // Per the owner's direction there is no email in the loop: the admin
  // issues a code on the staff page (shown once, in the response body —
  // never a URL, so it can't leak into history or a Referer) and hands it
  // to the member out-of-band; the member redeems it here. Codes are
  // single-use, expire in 30 minutes, are revoked by a newer issue, and
  // every failure returns the SAME generic refusal (no account
  // enumeration). The public endpoint is rate-limited per IP.
  const resetThrottle = new LoginThrottle({ windowMs: 10 * 60_000, maxFails: 5 });

  app.get("/reset-password", (req, res) => {
    setNoStore(res);
    res.send(resetPasswordPage(undefined, req.theme, authName(), newLoginCsrf(), req.mode));
  });

  app.post("/reset-password", (req, res) => {
    const ip = req.ip ?? "?";
    if (!resetThrottle.allowed(ip)) {
      setNoStore(res);
      return res.status(429).send(resetPasswordPage("Too many reset attempts from this address — please wait a few minutes.", req.theme, authName(), newLoginCsrf(), req.mode));
    }
    // The same one-time server-side form token used by /login works without
    // relying on an anonymous cookie in the hosted preview.
    const provided = String(req.body._lcsrf ?? "");
    if (!consumeLoginCsrf(provided)) {
      setNoStore(res);
      return res.status(403).send(resetPasswordPage("That page expired — please try again.", req.theme, authName(), newLoginCsrf(), req.mode));
    }
    const refuse = (m: string) => {
      setNoStore(res);
      return res.send(resetPasswordPage(m, req.theme, authName(), newLoginCsrf(), req.mode));
    };
    const GENERIC = "We couldn't verify that username and code. Check both, or ask your admin for a fresh code.";
    const username = String(req.body.username ?? "").trim();
    const code = String(req.body.code ?? "").trim();
    const password = String(req.body.password ?? "");
    const confirm = String(req.body.confirm ?? "");
    const member = username ? repo.getStaffByUsername(username) : undefined;
    if (!member || member.active !== 1) {
      resetThrottle.recordFail(ip); // credential guess — count it
      return refuse(GENERIC);
    }
    // Validate the password BEFORE consuming the code — a typo must not
    // burn the one-time code.
    if (password.length < 8) return refuse("The new password must be at least 8 characters.");
    if (password !== confirm) return refuse("The two new passwords do not match — nothing was changed.");
    // Atomic claim, scoped to this member: racing redemptions can't both
    // win, and a submission that pairs the code with a different (existing)
    // username cannot burn the owner's one-time code — the member match is
    // part of the claim, so a typo costs only this refusal (BH-04).
    const ownerId = repo.consumeResetCode(code, member.id);
    if (ownerId === null) {
      resetThrottle.recordFail(ip); // credential guess — count it
      return refuse(GENERIC);
    }
    repo.setStaffPassword(member.id, hashPassword(password));
    const purged = repo.purgeStaffSessions(member.id);
    repo.audit(null, member.username, "password_reset_code_used", `admin-issued code consumed; ${purged} session(s) ended`);
    res.redirect(`/login?msg=${encodeURIComponent("Password updated — sign in with your new password.")}`);
  });

  // ── Dashboard / queue / applicants ───────────────────────────────────────

  app.get("/", requireLogin, (req, res) => res.send(dashboardPage(c(req))));

  // Round 18: five operational queues replace the old top-level categories.
  // The legacy /queue link lands on the Human Review queue.
  app.get("/queue", requireLogin, (req, res) => {
    res.redirect(`/applicants?queue=human_review${req.query.filter === "urgent" ? "&priority=urgent" : ""}`);
  });

  // DEMO: visible organization switcher (sidebar). Admin-only; the active
  // organization scopes queues, dashboards, mail, search, CaseTypes,
  // templates and branding for this admin.
  app.post("/org/switch", requireLogin, requireRole("admin"), requirePlatformOwner, csrfCheck, (req, res) => {
    if (!req.staff!.can_switch_org) return res.status(403).send("403 — this account belongs to a single organization.");
    const id = Number(req.body.organization_id);
    const org = Number.isInteger(id) ? repo.getOrganization(id) : undefined;
    if (!org) return res.redirect("/?msg=" + encodeURIComponent("Unknown organization."));
    repo.setActiveOrganization(req.staff!.id, org.id);
    repo.audit(null, req.staff!.username, "organization_switched", `${org.id}:${org.name}`);
    res.redirect("/applicants?msg=" + encodeURIComponent(`Switched to ${organizationName(repo, org.id)}.`));
  });

  app.get("/onboarding", requireLogin, requireRole("admin"), (req, res) => {
    const orgId = organizationId(req);
    const checklist = buildOnboardingChecklist(repo, orgId, { gmailConfigured: Boolean(c(req).gmailConfigured) });
    res.send(onboardingPage(c(req), checklist, req.query.msg ? String(req.query.msg) : undefined));
  });
  app.post("/onboarding/templates-reviewed", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    if (!repo.listTemplates(orgId).length) {
      return res.redirect(303, "/onboarding?msg=" + encodeURIComponent("Create or save at least one reply template before marking the review complete."));
    }
    markTemplatesReviewed(repo.db, orgId, templateReviewDigest(repo, orgId));
    repo.audit(null, req.staff!.username, "onboarding_templates_reviewed", `organization ${orgId}`);
    buildOnboardingChecklist(repo, orgId, { gmailConfigured: Boolean(c(req).gmailConfigured) });
    res.redirect(303, "/onboarding?msg=" + encodeURIComponent("Reply-template review saved."));
  });
  app.post("/onboarding/web-form", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const enabled = String(req.body.enabled ?? "") === "1";
    chooseWebForm(repo.db, organizationId(req), enabled);
    repo.audit(null, req.staff!.username, enabled ? "onboarding_web_form_enabled" : "onboarding_web_form_disabled", `organization ${organizationId(req)}`);
    res.redirect(303, "/onboarding?msg=" + encodeURIComponent(enabled ? "API/web-form intake selected. Keep the endpoint credentials private." : "API/web-form selection removed."));
  });

  // DEMO: test intake — a simulated inbound message for one of the ACTIVE
  // organization's CaseTypes, processed by the real pipeline.
  app.get("/intake/test", requireLogin, requireRole("admin"), (req, res) => {
    res.send(intakeTestPage(c(req), {
      caseTypeCode: req.query.case_type ? String(req.query.case_type) : undefined,
      msg: req.query.msg ? String(req.query.msg) : undefined,
      expectedQueue: req.query.expected_queue ? String(req.query.expected_queue) : undefined,
    }));
  });
  app.post("/intake/test", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = organizationId(req);
    const ct = repo.getCaseType(String(req.body.case_type ?? ""), orgId);
    if (!ct) return res.redirect("/intake/test?msg=" + encodeURIComponent("Unknown CaseType for this organization."));
    const intendedQueueValue = String(req.body.expected_queue ?? "");
    if (!QUEUES.some((queue) => queue.key === intendedQueueValue)) {
      return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&msg=` + encodeURIComponent("Choose the queue this sample is intended to reach."));
    }
    const intendedQueue = intendedQueueValue as QueueKey;
    const from = String(req.body.from ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&msg=` + encodeURIComponent("A valid contact email is required."));
    const fromName = String(req.body.from_name ?? "").trim().slice(0, 80);
    const wanted = new Set(([] as string[]).concat(req.body.doc ?? []).map(String));
    const slots = repo.listDocumentDefinitions(ct.id).filter((d) => wanted.has(d.key));
    const body = String(req.body.body ?? "").slice(0, 8000);
    const factLines = body.split(/\r?\n/).filter((l) => /^[A-Za-z][A-Za-z0-9 _/-]{1,40}:\s*\S/.test(l.trim()));
    const attachments = await Promise.all(slots.map(async (d) => ({
      filename: `${d.key}.pdf`,
      mimeType: "application/pdf",
      content: await makeTextPdf([d.label, `Name: ${fromName || from}`, ...factLines]),
    })));
    const stamp = Date.now().toString(36);
    try {
      const result = await processEmail({
        id: `test-intake-${stamp}`, threadId: `test-intake-${stamp}`, from, fromName: fromName || undefined,
        subject: String(req.body.subject ?? ct.name).slice(0, 200) || ct.name, body,
        receivedAt: new Date().toISOString(), attachments, organizationId: orgId, caseTypeCode: ct.code,
      }, ctx);
      if (!result.applicantId) return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&expected_queue=${encodeURIComponent(intendedQueue)}&msg=` + encodeURIComponent("The message was parked by the intake gate (no case opened). Mention the CaseType in the subject."));
      const sampleCase = repo.getApplicant(result.applicantId);
      if (!sampleCase || (sampleCase.organization_id ?? 1) !== orgId || !repo.applicantVisibleTo(req.staff!, sampleCase)) {
        return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&msg=` + encodeURIComponent("The sample case could not be reloaded for queue verification."));
      }
      const actualQueue = queueOf(sampleCase, { hasDocuments: repo.listDocuments(sampleCase.id, { activeOnly: true }).length > 0 }).queue;
      recordSampleQueue(repo.db, { organizationId: orgId, applicantId: sampleCase.id, expectedQueue: intendedQueue, actualQueue });
      repo.audit(result.applicantId, req.staff!.username, "test_intake_submitted", `${ct.code}: ${slots.length} document(s); intended queue=${intendedQueue}; actual queue=${actualQueue}`);
      if (actualQueue !== intendedQueue) {
        return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&expected_queue=${encodeURIComponent(intendedQueue)}&msg=` + encodeURIComponent(`Sample did not reach its intended queue. Expected ${intendedQueue}; actual ${actualQueue}. Adjust the setup or expected destination and retry.`));
      }
      buildOnboardingChecklist(repo, orgId, { gmailConfigured: Boolean(c(req).gmailConfigured) });
      return res.redirect(backToCase(result.applicantId, `Sample reached its intended queue: ${actualQueue}.`));
    } catch (e) {
      const message = e instanceof PlanLimitExceededError
        ? `${PLAN_LIMIT_LABELS[e.limitKey]} allowance reached. No new case was accepted; retain and retry the submission after resolving usage.`
        : `Processing failed: ${(e as Error).message}`;
      return res.redirect(`/intake/test?case_type=${encodeURIComponent(ct.code)}&expected_queue=${encodeURIComponent(intendedQueue)}&msg=` + encodeURIComponent(message));
    }
  });

  app.get("/applicants", requireLogin, (req, res) => {
    res.send(
      applicantsPage(c(req), {
        search: req.query.q ? String(req.query.q) : undefined,
        queue: req.query.queue ? String(req.query.queue) : undefined,
        sub: req.query.sub ? String(req.query.sub) : undefined,
        // The public filter parameter is case_type; it resolves against
        // applicants.case_type_code (renamed from `programme` by C2).
        caseType: req.query.case_type ? String(req.query.case_type) : undefined,
        intake: req.query.intake ? String(req.query.intake) : undefined,
      })
    );
  });

  // Realm guard: a case is only visible to accounts in the SAME realm —
  // live admins never open mock cases, demo accounts never open live ones.
  const sameRealm = (req: Request, a: { demo?: number } | null): boolean =>
    Boolean(a) && (a!.demo ?? 0) === (req.staff!.demo ?? 0);

  // PPR P1-8: the four automation actions are distinct permissions, replacing
  // the admin/user role split for them. Admins hold all four; other staff hold
  // what they were granted (see repo.hasPermission for the default grants).
  const requirePermission = (permission: Permission) =>
    (req: Request, res: Response, next: NextFunction): void => {
      if (req.staff && repo.hasPermission(req.staff.id, permission)) {
        next();
        return;
      }
      res.status(403).send(`403 — you do not hold the “${PERMISSION_LABELS[permission]}” permission.`);
    };

  // OR-8: visibility scoping covers EVERY case surface — the case page,
  // compose, replay and every POST action. Unknown ids and out-of-scope ids
  // get the SAME refusal, so scoped staff can't probe which cases exist.
  app.use("/case/:id", requireLogin, (req, res, next) => {
    const a = repo.getApplicant(Number(req.params.id));
    // Realm guard at the ONE choke point every /case/:id route passes through
    // (pages, compose, replay, notes, tasks, decisions, reminders…): a
    // cross-realm case is indistinguishable from a non-existent one.
    if (a && !sameRealm(req, a)) {
      res.status(404).send("Case not found.");
      return;
    }
    if (!a || !repo.applicantVisibleTo(req.staff!, a)) {
      res.status(403).send(layout({
        title: "Outside your case types",
        institution: instName(req),
        user: req.staff,
        unread: repo.unreadCount(req.staff!.id, req.staff!.demo, repo.caseScopeFor(req.staff!)),
        csrf: req.csrfToken,
        content: `<div class="card" style="max-width:560px;margin:60px auto;text-align:center">
          <h1>This case is outside your assigned case types</h1>
          <p class="sub">You can only open cases whose case type you handle. If this should be yours, ask an administrator to update your visibility scope.</p>
          <p><a class="btn" href="/applicants">← Back to your queues</a></p>
        </div>`,
      }));
      return;
    }
    next();
  });

  app.get("/case/:id", requireLogin, (req, res) => {
    const a = repo.getApplicant(Number(req.params.id));
    if (!a || !sameRealm(req, a)) return res.status(404).send("Case not found.");
    const orgId = organizationId(req);
    const arsRepo = new ArsRepo(repo);
    const depts = arsRepo.listDepartments(orgId);
    const currentDept = (a as unknown as { department_id?: number | null }).department_id ?? null;
    const analysis = repo.db.prepare(
      `SELECT language, intent_confidence, spam_score, is_spam, is_duplicate, duplicate_of_email_id, sensitive_flags_json, missing_info FROM email_analysis WHERE organization_id = ? AND applicant_id = ? ORDER BY id DESC LIMIT 1`
    ).get(orgId, a.id) as { language: string; intent_confidence: number; spam_score: number; is_spam: number; is_duplicate: number; duplicate_of_email_id: number | null; sensitive_flags_json: string; missing_info: number } | undefined;
    const escHtml = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
    const badges: string[] = [];
    if (analysis) {
      let sensitiveCount = 0;
      try { const parsed = JSON.parse(analysis.sensitive_flags_json || "[]"); sensitiveCount = Array.isArray(parsed) ? parsed.length : 0; } catch { sensitiveCount = 0; }
      badges.push(`<span class="badge b-gray">lang: ${escHtml(analysis.language)}</span>`);
      badges.push(`<span class="badge b-gray">conf: ${Math.round(analysis.intent_confidence * 100)}%</span>`);
      if (sensitiveCount > 0) badges.push(`<span class="badge b-red">sensitive PII</span>`);
      if (analysis.is_spam) badges.push(`<span class="badge b-orange">spam score ${Math.round(analysis.spam_score * 100)}%</span>`);
      if (analysis.is_duplicate || analysis.duplicate_of_email_id) badges.push(`<span class="badge b-orange">possible duplicate</span>`);
      if (analysis.missing_info) badges.push(`<span class="badge b-orange">KB gap logged</span>`);
    }
    const arsPanel = (depts.length || analysis) ? `
      <section class="card" style="margin-top:16px" aria-label="Department routing and analysis">
        <div class="card-head"><h2>Routing &amp; Inbound Analysis</h2><div style="display:flex;gap:6px;flex-wrap:wrap">${badges.join("") || `<span class="small muted">no analysis yet</span>`}</div></div>
        <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
          <form method="post" action="/case/${a.id}/department" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input type="hidden" name="_csrf" value="${escHtml(req.csrfToken ?? "")}">
            <label class="small muted" for="case-dept">Department</label>
            <select id="case-dept" name="department_id" style="width:auto">
              <option value="">Unassigned</option>
              ${depts.map((d) => `<option value="${d.id}"${currentDept === d.id ? " selected" : ""}>${escHtml(d.name)}</option>`).join("")}
            </select>
            <button class="btn small ghost" type="submit">Reassign</button>
          </form>
          <a class="btn small ghost" href="/mail/history?email=${encodeURIComponent(a.email_address)}">Sender history</a>
        </div>
      </section>` : "";
    const html = casePage(c(req), a, req.query.msg ? String(req.query.msg) : undefined);
    res.send(arsPanel ? html.replace("</main>", `${arsPanel}\n  </main>`) : html);
  });

  app.get("/inbound-attachments/:id", requireLogin, (req, res) => {
    const attachmentId = Number(req.params.id);
    if (!Number.isSafeInteger(attachmentId) || attachmentId < 1) return res.status(404).send("File not found.");
    const file = getInboundAttachment(repo.db, organizationId(req), attachmentId);
    if (!file?.applicant_id) return res.status(404).send("File not found.");
    const applicant = repo.getApplicant(file.applicant_id);
    if (!applicant || !sameRealm(req, applicant) || !repo.applicantVisibleTo(req.staff!, applicant)) return res.status(404).send("File not found.");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", file.mime || "application/octet-stream");
    res.setHeader("Content-Length", String(file.content.byteLength));
    res.setHeader("Content-Disposition", `attachment; filename="${file.filename.replace(/[\\r\\n"\\\\]/g, "_")}"`);
    res.send(file.content);
  });

  /** Decision replay — the step-by-step chain behind any flag/verdict. */
  app.get("/case/:id/replay", requireLogin, (req, res) => {
    const a = repo.getApplicant(Number(req.params.id));
    if (!a || !sameRealm(req, a)) return res.status(404).send("Case not found.");
    res.send(replayPage(c(req), a));
  });

  /** Tasks — turn a case into work items. */
  app.post("/case/:id/task/add", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const title = String(req.body.title ?? "").trim();
    if (!title) return res.redirect(backToCase(id, "Task title was empty — nothing added."));
    repo.addTask(id, title, req.staff!.id);
    staffAction(req, id, "task_added", title);
    res.redirect(backToCase(id, "Task added."));
  });

  app.post("/case/:id/task/toggle", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const taskId = Number(req.body.task_id);
    const tasks = repo.listTasks(id).filter((t) => t.id === taskId);
    if (tasks.length) {
      repo.toggleTask(taskId, !tasks[0].done);
      staffAction(req, id, "task_toggled", `#${taskId} → ${tasks[0].done ? "open" : "done"}`);
    }
    res.redirect(backToCase(id, "Task updated."));
  });

  /**
   * Human handoff on held drafts (v3 feature 16): the system prepared a
   * reply but did not send it. Staff can [Send], [Save changes] or [Discard].
   */
  app.post("/case/:id/draft", requireLogin, csrfCheck, async (req, res) => {
    const id = Number(req.params.id);
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    const draft = repo.queuedOutbox(id);
    if (!draft) return res.redirect(backToCase(id, "No draft on file."));
    // PPR P1-3/P1-8: an ordinary draft is officer work (staff send paths stay
    // allowed); a draft awaiting APPROVAL may only be released by a holder of
    // the "Approve automation" permission.
    if (draft.needs_approval && !repo.hasPermission(req.staff!.id, "approve_automation")) {
      return res.status(403).send(`403 — you do not hold the “${PERMISSION_LABELS.approve_automation}” permission.`);
    }
    const decision = String(req.body.decision ?? "");
    const subject = String(req.body.subject ?? draft.subject);
    const body = String(req.body.body ?? draft.body);

    if (decision === "discard") {
      repo.deleteOutbox(draft.id);
      staffAction(req, id, "draft_discarded", `"${subject}"`);
      return res.redirect(backToCase(id, "Draft discarded."));
    }
    if (decision === "edit") {
      repo.updateOutbox(draft.id, subject, body);
      staffAction(req, id, "draft_edited", `"${subject}"`);
      return res.redirect(backToCase(id, "Draft saved — send it when ready."));
    }
    if (decision !== "send") {
      return res.redirect(backToCase(id, "Unknown draft action — nothing sent."));
    }
    // Never let internal routing boilerplate ("INTERNAL — DO NOT AUTO-SEND…")
    // leave the building — the officer must replace it with a real reply first.
    if (body.trimStart().startsWith("INTERNAL \u2014 DO NOT AUTO-SEND")) {
      return res.redirect(backToCase(id, "That draft still contains internal routing notes — edit the body before sending."));
    }
    // The held draft remembers which template rendered it — approving the
    // draft honours that template's pack attachment exactly like a direct
    // send would. Without this, held replies (the common path under the
    // qualification gate) went out without the promised pack PDFs.
    // Claim BEFORE the awaited send: a second concurrent approval reads the
    // same queued draft only until this update fires — from here on it loses.
    if (!repo.claimOutboxDraft(draft.id, new Date().toISOString())) {
      return res.redirect(backToCase(id, "That draft is already being sent — refresh before trying again."));
    }
    const draftTpl = draft.template_key ? repo.getTemplate(draft.template_key, organizationId(req)) : undefined;
    const pack = packForTemplate(draftTpl?.attach_pack, id, req.staff!.username);
    const incompletePack = incompletePackMessage(pack);
    if (incompletePack) {
      repo.releaseOutboxDraft(draft.id);
      return res.redirect(backToCase(id, incompletePack));
    }
    // The draft id is the logical identity of this send: a double click or a
    // retried request after a refusal reuses `draft:<id>` (and the ledger only
    // allows a new attempt after a definitive provider rejection).
    try {
      const outcome = await sendOrgMail(a, subject, body, {
        banner: draftTpl && draftTpl.include_banner === 0 ? null : emailBanner(repo, organizationId(req)),
        attachments: pack ? pack.files : [],
      }, { idempotencyKey: `draft:${draft.id}`, actor: req.staff!.username, outboxId: draft.id });
      if (outcome.status === "sent") {
        repo.insertEmail({
          applicant_id: id, message_id: `handoff-${draft.id}-${Date.now()}`, thread_id: a.thread_id,
          direction: "out", from_addr: "", to_addr: a.email_address, subject, body,
          category: null, auto: 0, at: new Date().toISOString(),
          attachments: pack ? pack.files.map((f) => f.filename) : [],
        });
        repo.deleteOutbox(draft.id);
        staffAction(req, id, "human_override", `approved held draft: "${subject}"${pack ? ` (+${pack.label} pack, ${pack.files.length} file(s))` : ""}`);
        res.redirect(backToCase(id, `Reply sent${pack ? ` with the ${pack.label} pack attached` : ""}.`));
        return;
      }
      if (outcome.status === "ambiguous") {
        // Acceptance-unknown: the mail may already be on the wire. The draft
        // stays CLAIMED (no release) and every further send for this case is
        // held until a human checks the mailbox and reconciles the attempt.
        repo.audit(id, req.staff!.username, "delivery_outcome_uncertain",
          `held draft "${subject}" send outcome unknown (${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`);
        res.redirect(backToCase(id, "The send outcome is unknown — the mail may already have been sent. Check the sent folder, then record the delivery outcome before resending."));
        return;
      }
      if (outcome.status === "blocked") {
        // Nothing reached the provider: an earlier recorded outcome (or an
        // unresolved attempt for this case) stopped the send before the wire.
        // Keep the claim only when the pending attempt is this very draft's
        // own unresolved send; otherwise release it so the officer is not
        // locked out of a draft that was never put on the wire.
        const attempt = outcome.attempt;
        const holdsThisDraft = Boolean(attempt && attempt.outbox_id === draft.id && attempt.state !== "provider_accepted");
        if (!holdsThisDraft) repo.releaseOutboxDraft(draft.id);
        res.redirect(backToCase(id, blockedDeliveryMessage(outcome)));
        return;
      }
      repo.releaseOutboxDraft(draft.id); // definitive refusal: retry is safe
      repo.audit(id, req.staff!.username, "send_failed", outcome.message);
      res.redirect(backToCase(id, `Send failed: ${outcome.message}`));
    } catch (e) {
      repo.releaseOutboxDraft(draft.id); // let the officer retry the send
      if (e instanceof MailDeliveryUnavailableError) {
        repo.audit(id, req.staff!.username, "email_not_delivered", `held draft "${subject}" remains queued because mail is not connected`);
        return res.redirect(backToCase(id, "Mail is not connected — draft remains queued."));
      }
      repo.audit(id, req.staff!.username, "send_failed", (e as Error).message);
      res.redirect(backToCase(id, `Send failed: ${(e as Error).message}`));
    }
  });

  /**
   * Reconcile an acceptance-unknown delivery attempt. The officer checked the
   * provider's sent folder and says whether the mail went out:
   *   - accepted → the attempt is closed as delivered, never resent;
   *   - rejected → the attempt is closed as not sent and a held draft's claim
   *     is released so the officer may retry deliberately.
   * Requires the "Record outcome" permission (a deliberate, audited human
   * decision). One attempt, one resolution: the ledger update is the gate.
   */
  app.post("/case/:id/delivery-attempt/:attemptId/resolve", requireLogin, requirePermission("record_outcome"), csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const attemptId = Number(req.params.attemptId);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(attemptId)) return res.status(404).send("Case not found.");
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    const resolution = String(req.body.resolution ?? "");
    if (resolution !== "accepted" && resolution !== "rejected") {
      return res.redirect(backToCase(id, "Unknown resolution — nothing changed."));
    }
    const orgId = organizationId(req);
    const attempt = repo.getDeliveryAttempt(attemptId, orgId);
    if (!attempt || attempt.applicant_id !== id) {
      return res.status(404).send("Delivery attempt not found.");
    }
    // A fresh `intent_recorded` row may be a LIVE send in this very process —
    // reconciling it would release the draft claim and let a second dispatch
    // race the first (and a late provider answer would overwrite the verdict).
    // Only settled outcomes, or rows old enough to be crash remnants, pass.
    if (attempt.state === "intent_recorded" && !repo.deliveryAttemptReconcilable(attemptId, orgId)) {
      return res.redirect(backToCase(id, "That send is still in progress — wait for the provider to answer (or for the attempt to time out) before recording an outcome."));
    }
    if (!repo.reconcileDeliveryAttempt(attemptId, orgId, resolution)) {
      return res.redirect(backToCase(id, "That delivery attempt is already resolved — refresh the page."));
    }
    // A rejected outcome proves nothing left the building: release the claim
    // on the case's queued draft (whichever send path took it) so the officer
    // may retry deliberately. While the attempt was unresolved, the ledger's
    // case-wide hold already prevented any other send.
    if (resolution === "rejected") {
      const draft = repo.queuedOutbox(id);
      if (draft) repo.releaseOutboxDraft(draft.id);
    }
    repo.audit(id, req.staff!.username, "delivery_attempt_reconciled",
      `attempt #${attemptId} (${attempt.to_address}, "${attempt.subject}") recorded as ${resolution === "accepted" ? "delivered" : "not delivered"}`);
    res.redirect(backToCase(id, resolution === "accepted"
      ? "Delivery recorded as sent — nothing will be resent."
      : "Delivery recorded as not sent — you can send the reply again."));
  });

  app.post("/case/:id/action", requireLogin, csrfCheck, async (req, res) => {
    const id = Number(req.params.id);
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    const action = String(req.body.action ?? "");

    if (action === "advance" || action === "complete") {
      const to: LifecycleStage | undefined =
        action === "complete"
          ? "completed"
          : LIFECYCLE_ORDER[LIFECYCLE_ORDER.indexOf(a.lifecycle) + 1];
      if (to) {
        // P1-4: a profile may declare required information per stage. Moving
        // INTO a stage whose list is not yet satisfied is refused with the
        // missing items named — staff decide what to collect; the console
        // refuses to pretend the stage is ready. Empty list (the default) =
        // no enforcement; the generic profile keeps its generated matrix
        // as the richer requirements source.
        const stageCfg = repo.caseTypeForCase(id)?.stages?.find((s) => s.id === to);
        const requires = stageCfg?.requires ?? [];
        if (requires.length) {
          const docs = repo.listDocuments(id, { activeOnly: true });
          const satisfied = (item: string): boolean => {
            const k = item.trim().toLowerCase();
            return docs.some((d) =>
              String(d.document_type).toLowerCase() === k
              || Object.keys(d.extracted_fields ?? {}).some((f) => f.toLowerCase() === k)
              || String(d.extracted_text ?? "").toLowerCase().includes(k));
          };
          const missing = requires.filter((r) => !satisfied(r));
          if (missing.length) {
            return res.redirect(backToCase(id, `Cannot move to “${stageCfg?.label ?? to}” yet — still needed: ${missing.join(", ")}.`));
          }
        }
        repo.setLifecycle(id, to, req.staff!.username, `advanced by ${req.staff!.display_name}`);
        if (to === "verification" || to === "completed") staffAction(req, id, "case_action", `moved to ${to}`);
        else staffAction(req, id, "case_action", `advanced to ${to}`);
        return res.redirect(backToCase(id, `Status → ${LIFECYCLE_LABELS[to]}.`));
      }
    }

    if (action === "request_info") {
      // Actions open a READY, pre-filled reply — nothing leaves until the
      // officer has seen it and pressed Send on the compose page.
      const activeDocs = repo.listDocuments(id, { activeOnly: true });
      const tplKey = activeDocs.length === 0 ? "docs_request" : "missing_documents";
      return res.redirect(`/case/${id}/compose?template=${tplKey}`);
    }
    if (action === "ack_receipt") {
      return res.redirect(`/case/${id}/compose?template=ack_received`);
    }
    if (action === "status_answer") {
      return res.redirect(`/case/${id}/compose?template=status_answer`);
    }
    res.redirect(backToCase(id, "No action taken."));
  });

  // Rapid double-click protection for template sends: the same officer sending
  // the same template to the same case within 5s is treated as one action.
  // Entries past the window are worthless, so the map is pruned by age on each
  // call. The previous shape capped the size with `recentSends.clear()`, which
  // discarded EVERY in-flight guard the moment a busy office crossed the cap —
  // the same bulk-wipe mistake src/web/throttle.ts documents for logins, and
  // here it silently re-opened the duplicate send the guard exists to prevent.
  // Rapid double-click protection for template sends: the same officer sending
  // the same template to the same case within 5 s is treated as one action
  // (see SendGuard for why the window is pruned instead of cleared).
  const sendGuard = new SendGuard();
  const sendGuardOk = (key: string): boolean => sendGuard.allow(key);

  /** PPR P0-5: resolve the organization-owned set attached to a template.
   *  Missing/empty sets are audited and callers block the send; only sets
   *  owned by the SENDING organization resolve (E3: no privileged channel). */
  const packForTemplate = (ref: string | undefined, applicantId: number, actor: string): { files: PackFile[]; label: string; issues: string[] } | null => {
    if (!ref || ref === "none") return null;
    const applicant = repo.getApplicant(applicantId);
    const resolved = repo.attachmentSetFiles(applicant?.organization_id ?? 1, ref);
    if (resolved.issues.length) repo.audit(applicantId, actor, "pack_incomplete", resolved.issues.join("; "));
    return { files: resolved.files, label: resolved.label, issues: resolved.issues };
  };
  const incompletePackMessage = (pack: { issues: string[] } | null): string | null =>
    pack?.issues.length ? `Attachment pack is incomplete — ${pack.issues[0]}. Nothing was sent.` : null;

  app.post("/case/:id/send", requireLogin, csrfCheck, async (req, res) => {
    const id = Number(req.params.id);
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    if (a.organization_id && repo.isOrganizationSuspended(a.organization_id)) {
      return res.redirect(backToCase(id, "This workspace is suspended — nothing was sent."));
    }
    const tpl = repo.getTemplate(String(req.body.template ?? ""), organizationId(req));
    if (!tpl) return res.redirect(backToCase(id, "Unknown template."));
    const activeDocs = repo.listDocuments(id, { activeOnly: true });
    const requirements = repo.effectiveRequirements(a).filter((r) => r.required);
    const present = activeDocs.map((d) => d.document_type);
    const { missing } = fillSlots(requirements, present);
    const rendered = renderTemplate(tpl.subject, tpl.body, {
      ref: a.ref_number,
      institution: instName(req),
      name: a.full_name ?? undefined,
      missingLabels: missing.map((m) => docLabel(m.document_type)),
      checklist: checklistText({ requirements, presentTypes: present }),
      statusLabel: LIFECYCLE_LABELS[a.lifecycle],
    });
    // "Preview" in the Responses card: show the rendered reply in-page, send nothing.
    if (req.body.preview !== undefined) {
      return res.send(casePage(c(req), a, "Preview only — nothing has been sent.", rendered));
    }
    const pack = packForTemplate(tpl.attach_pack, id, req.staff!.username);
    const incompletePack = incompletePackMessage(pack);
    if (incompletePack) return res.redirect(backToCase(id, incompletePack));
    if (!sendGuardOk(`${req.staff!.id}:${id}:${tpl.key}`)) {
      return res.redirect(backToCase(id, "Duplicate send ignored — that reply was just sent."));
    }
    const sendKey = `manual:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
    try {
      const outcome = await sendOrgMail(a, rendered.subject, rendered.body, {
        banner: tpl.include_banner === 0 ? null : emailBanner(repo, organizationId(req)),
        attachments: pack ? pack.files : [],
      }, { idempotencyKey: sendKey, actor: req.staff!.username });
      if (outcome.status === "ambiguous") {
        repo.audit(id, req.staff!.username, "delivery_outcome_uncertain",
          `manual template reply "${rendered.subject}" send outcome unknown (${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`);
        return res.redirect(backToCase(id, "The send outcome is unknown — the mail may already have been sent. Check the sent folder, then record the delivery outcome before resending."));
      }
      if (outcome.status === "blocked") return res.redirect(backToCase(id, blockedDeliveryMessage(outcome)));
      if (outcome.status === "rejected") {
        repo.audit(id, req.staff!.username, "send_failed", outcome.message);
        return res.redirect(backToCase(id, `Send failed: ${outcome.message}`));
      }
    } catch (e) {
      if (e instanceof MailDeliveryUnavailableError) {
        repo.audit(id, req.staff!.username, "email_not_delivered", `manual template reply "${rendered.subject}" not sent because mail is not connected`);
        return res.redirect(backToCase(id, "Mail is not connected — no reply was sent."));
      }
      repo.audit(id, req.staff!.username, "send_failed", (e as Error).message);
      return res.redirect(backToCase(id, `Send failed: ${(e as Error).message}`));
    }
    repo.insertEmail({
      applicant_id: id, message_id: `manual-${Date.now()}`, thread_id: a.thread_id, direction: "out",
      from_addr: "", to_addr: a.email_address, subject: rendered.subject, body: rendered.body, category: null, auto: 0,
      at: new Date().toISOString(),
      attachments: pack ? pack.files.map((f) => f.filename) : [],
    });
    staffAction(req, id, "email_sent_manual", `template ${tpl.key}: "${rendered.subject}"${pack ? ` (+${pack.label} pack, ${pack.files.length} file(s))` : ""}`);
    res.redirect(backToCase(id, `Sent "${tpl.name}"${pack ? ` with the ${pack.label} pack attached` : ""}.`));
  });

  /** PPR P0-5: send an attachment set with its wrapper template. The set is
   *  named explicitly — legacy names map to the migrated profile's seeded
   *  sets; anything else must be one of the organization's own sets. */
  app.post("/case/:id/send-pack", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const id = Number(req.params.id);
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    const kind = String(req.body.kind ?? "");
    const resolved = repo.attachmentSetFiles(a.organization_id ?? organizationId(req), kind);
    if (!kind || kind === "none" || resolved.issues.some((i) => i.includes("does not exist"))) {
      return res.redirect(backToCase(id, "Unknown attachment set — nothing sent."));
    }
    const tpl = repo.getTemplate("docs_request", organizationId(req));
    if (!tpl) return res.redirect(backToCase(id, "Template missing — nothing sent."));
    // Double-click protection (same 5 s window as /case/:id/send): the pack
    // key is minted fresh per request, so a double-submit would otherwise be
    // two logical sends. Checked before any pack/audit work so a repeat click
    // leaves no side effects at all.
    if (!sendGuardOk(`${req.staff!.id}:pack:${a.id}:${kind}`)) {
      return res.redirect(backToCase(id, "Duplicate send ignored — that attachment set was just sent."));
    }
    const rendered = renderTemplate(tpl.subject, tpl.body, {
      ref: a.ref_number,
      institution: instName(req),
      name: a.full_name ?? undefined,
      missingLabels: [],
      checklist: "",
      statusLabel: LIFECYCLE_LABELS[a.lifecycle],
      caseType: repo.caseTypeForCase(a.id)?.name,
    });
    const pack = resolved;
    // Missing pack files must block the send, not merely be audited after
    // the applicant has received an incomplete set.
    if (pack.issues.length) {
      repo.audit(id, req.staff!.username, "pack_incomplete", pack.issues.join("; "));
      return res.redirect(backToCase(id, `Attachment pack is incomplete — ${pack.issues[0]}. Nothing was sent.`));
    }
    const packKey = `pack:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
    try {
      const outcome = await sendOrgMail(a, rendered.subject, rendered.body, {
        banner: tpl.include_banner === 0 ? null : emailBanner(repo, organizationId(req)),
        attachments: pack.files,
      }, { idempotencyKey: packKey, actor: req.staff!.username });
      if (outcome.status === "ambiguous") {
        repo.audit(id, req.staff!.username, "delivery_outcome_uncertain",
          `attachment-set reply "${rendered.subject}" send outcome unknown (${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`);
        return res.redirect(backToCase(id, "The send outcome is unknown — the mail may already have been sent. Check the sent folder, then record the delivery outcome before resending."));
      }
      if (outcome.status === "blocked") return res.redirect(backToCase(id, blockedDeliveryMessage(outcome)));
      if (outcome.status === "rejected") {
        repo.audit(id, req.staff!.username, "send_failed", outcome.message);
        return res.redirect(backToCase(id, `Send failed: ${outcome.message}`));
      }
    } catch (e) {
      if (e instanceof MailDeliveryUnavailableError) {
        repo.audit(id, req.staff!.username, "email_not_delivered", `manual attachment-set reply "${rendered.subject}" not sent because mail is not connected`);
        return res.redirect(backToCase(id, "Mail is not connected — no reply was sent."));
      }
      repo.audit(id, req.staff!.username, "send_failed", (e as Error).message);
      return res.redirect(backToCase(id, `Send failed: ${(e as Error).message}`));
    }
    repo.insertEmail({
      applicant_id: id, message_id: `pack-${Date.now()}`, thread_id: a.thread_id, direction: "out",
      from_addr: "", to_addr: a.email_address, subject: rendered.subject, body: rendered.body, category: null, auto: 0,
      at: new Date().toISOString(),
      attachments: pack.files.map((f) => f.filename),
    });
    staffAction(req, id, "attachment_set_sent",
      `${pack.files.length} document(s): "${rendered.subject}"`);
    res.redirect(backToCase(id, `Attachment set “${pack.label}” sent — ${pack.files.length} document(s) attached.`));
  });

  // Compose: an action (e.g. "Request missing documents") or any template
  // opens a full-page reply with everything pre-filled — the officer edits if
  // they want, presses Send, done. One obvious path: draft → send.
  const renderFor = (a: ApplicantRow, subject: string, body: string) =>
    renderTemplate(subject, body, {
      ref: a.ref_number,
      institution: organizationName(repo, a.organization_id ?? 1),
      name: a.full_name ?? undefined,
      missingLabels: repo.effectiveRequirements(a)
        .filter((r) => r.required)
        .filter((r) => !repo.listDocuments(a.id, { activeOnly: true }).some((d) => d.document_type === r.document_type))
        .map((r) => docLabel(r.document_type)),
      checklist: checklistText({
        requirements: repo.effectiveRequirements(a),
        presentTypes: repo.listDocuments(a.id, { activeOnly: true }).map((d) => d.document_type),
      }),
      statusLabel: LIFECYCLE_LABELS[a.lifecycle],
      caseType: repo.caseTypeForCase(a.id)?.name,
    });

  /** Gateway-backed AI text proposal. The only write is an approval-only outbox draft. */
  app.post("/case/:id/ai-reply", requireLogin, requirePermission("send_automated"), csrfCheck, async (req, res) => {
    setNoStore(res);
    const id = Number(req.params.id);
    const orgId = ownOrganizationId(req);
    const requestKey = String(req.body.request_key ?? "").trim();
    const action = String(req.body.action ?? "draft");
    const templateKey = String(req.body.template_key ?? "").trim();
    const hold = (reason: string, message: string) => {
      repo.audit(id, req.staff!.username, "ai_reply_draft_hold", `reason=${reason.slice(0, 100)}; sent=0; approved=0`);
      return res.redirect(backToCase(id, message));
    };
    if (!/^ai-reply-[a-f0-9]{32}$/i.test(requestKey) || !["draft", "regenerate"].includes(action) || !templateKey) {
      return hold("draft_invalid_request", "Refresh the case page and submit a new AI draft request. Intake and template processing were not changed.");
    }
    const runtime = ctx.adapters.aiRuntime;
    const taskPolicy = runtime?.config.policy.tasks.draft_reply;
    if (!runtime || !runtime.config.enabled || !taskPolicy || !runtime.providers.has(taskPolicy.provider)) {
      return hold("draft_disabled", "AI drafting is disabled by the owner-approved runtime policy. Intake and template drafts remain available.");
    }
    let input: ReturnType<typeof buildReplyDraftInput>;
    try {
      input = buildReplyDraftInput(repo, id, orgId, templateKey);
    } catch {
      return hold("draft_wrong_tenant", "Choose a case and template from this workspace. No draft was created and no mail was sent.");
    }
    if (action === "regenerate") {
      const prior = String(req.body.regenerate_of ?? "").trim() || repo.queuedOutbox(id)?.source_ai_operation_id || "";
      input.regenerationOf = /^[a-zA-Z0-9:_-]{8,180}$/.test(prior) ? prior : null;
    }
    try {
      const result = await draftAiReply(runtime, {
        repo,
        context: authorizedAiStaffContext({
          id: req.staff!.id, organization_id: orgId, role: req.staff!.role, active: req.staff!.active, permissionChecked: true,
        }),
        idempotencyKey: requestKey,
        input,
      });
      if (result.status === "queued") {
        return hold(`deferred_${result.reasonCode}`, `AI drafting is held for bounded encrypted replay (queue ${result.queueId}; ${result.reasonCode}). Intake and template processing continue; no mail was sent.`);
      }
      if (result.status === "uncertain") {
        return hold(`draft_uncertain_${result.reasonCode}`, "The provider outcome is uncertain and held for reconciliation. No draft was written; intake and template processing continue.");
      }
      if (result.status === "held") {
        return hold(`draft_held_${result.reasonCode}`, `AI drafting was held (${result.reasonCode}). Intake and template processing continue; no mail was sent.`);
      }
      if (result.status === "duplicate") {
        return hold("draft_duplicate", `This AI draft request was already recorded (${result.priorStatus}); refresh for a new request. No additional charge was made.`);
      }
      if (result.status === "no_result") {
        return hold(`draft_failure_${result.reasonCode}`, `No valid AI draft was produced (${result.reasonCode}). Intake and template processing continue; no mail was sent.`);
      }
      if (result.status !== "succeeded") {
        return hold("draft_failure_unknown_status", "AI drafting did not complete. Intake and template processing are unchanged; no mail was sent.");
      }
      repo.audit(id, req.staff!.username, action === "regenerate" ? "ai_reply_regenerated" : "ai_reply_draft_created",
        `operation=${result.operationId}; provider=${taskPolicy.provider}; model=${taskPolicy.model}; needs_approval=1; sent=0; approved=0${input.regenerationOf ? `; regeneration_of=${input.regenerationOf}` : ""}`);
      return res.redirect(backToCase(id, "AI-generated draft saved for human approval. It was not sent, approved or used as a case outcome."));
    } catch (error) {
      const reason = error instanceof Error && /draft_source_deleted/.test(error.message) ? "draft_source_deleted" : "draft_failure_exception";
      return hold(reason, "AI drafting did not complete. Intake and deterministic/template processing are unchanged; no mail was sent.");
    }
  });

  // ── Gmail-style mail window ─────────────────────────────────────────────────
  // Every conversation (received AND sent), grouped by thread, newest first.
  // Incoming mail arrives unread; opening a conversation reads it. Scoped by
  // case-type scope and demo realm exactly like every other case surface.
  const MAIL_FOLDERS = new Set(["inbox", "unread", "starred", "important", "sent", "archive", "all", "spam", "bin"]);
  /** Only local /mail… paths ever go into the `back` round-trip — open-redirect guard. */
  const mailBack = (raw: unknown, fallback: string): string =>
    typeof raw === "string" && raw.startsWith("/mail") ? raw : fallback;

  app.get("/mail", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const arsRepo = new ArsRepo(repo);
    const q = req.query.q !== undefined ? String(req.query.q).trim() : undefined;
    const f = String(req.query.f ?? "inbox");
    const folder = MAIL_FOLDERS.has(f) && f !== "unread" ? f : "inbox";
    const unreadOnly = f === "unread";
    const filters = {
      category: String(req.query.category ?? "").trim() || undefined,
      status: String(req.query.status ?? "").trim() || undefined,
      priority: String(req.query.priority ?? "").trim() || undefined,
      departmentId: String(req.query.department_id ?? "").trim() || undefined,
      assignedTo: String(req.query.assigned_to ?? "").trim() || undefined,
      sender: String(req.query.sender ?? "").trim() || undefined,
      dateFrom: String(req.query.date_from ?? "").trim() || undefined,
      dateTo: String(req.query.date_to ?? "").trim() || undefined,
      hasAttachments: req.query.has_attachments === "1" || undefined,
    };
    const pageRaw = Number(req.query.page ?? 1);
    const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
    const baseOpts = { caseTypes: repo.caseScopeFor(req.staff!), demo: req.staff!.demo };
    const threads = repo.mailThreads({
      ...baseOpts, q: q || undefined, unreadOnly, folder, page,
      category: filters.category,
      status: filters.status,
      priority: filters.priority,
      departmentId: filters.departmentId ? Number(filters.departmentId) || undefined : undefined,
      assignedTo: filters.assignedTo ? Number(filters.assignedTo) || undefined : undefined,
      sender: filters.sender,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      hasAttachments: filters.hasAttachments,
    });
    const counts = repo.mailFolderCounts(baseOpts);
    const sp = new URLSearchParams({ f: unreadOnly ? "unread" : folder });
    if (q) sp.set("q", q);
    for (const [k, v] of [["category", filters.category], ["status", filters.status], ["priority", filters.priority], ["department_id", filters.departmentId], ["assigned_to", filters.assignedTo], ["sender", filters.sender], ["date_from", filters.dateFrom], ["date_to", filters.dateTo]] as const) {
      if (v) sp.set(k, v);
    }
    if (filters.hasAttachments) sp.set("has_attachments", "1");
    const backUrl = `/mail?${sp.toString()}`;
    res.send(mailPage(c(req), {
      threads, q, folder, unreadOnly, counts, backUrl, page,
      hasMore: threads.length === Repo.MAIL_PAGE_SIZE,
      filters,
      departments: arsRepo.listDepartments(orgId),
      staffList: repo.listStaff(orgId),
      categories: repo.listEmailCategories(orgId).map((cat) => ({ key: cat.key, label: cat.label || cat.key })),
      savedViews: arsRepo.listSavedViews(orgId, req.staff!.id),
    }));
  });

  app.get("/mail/thread/:tkey", requireLogin, (req, res) => {
    const tkey = String(req.params.tkey);
    const orgId = organizationId(req);
    const emails = repo.emailsForThread(tkey, orgId);
    if (!emails.length) {
      return res.status(404).send(layout({
        title: "Conversation not found",
        institution: instName(req),
        user: req.staff,
        unread: repo.unreadCount(req.staff!.id, req.staff!.demo, repo.caseScopeFor(req.staff!)),
        csrf: req.csrfToken,
        content: `<div class="card" style="max-width:560px;margin:60px auto;text-align:center">
          <h1>Conversation not found</h1>
          <p class="sub">That conversation does not exist (or has no messages yet).</p>
          <p><a class="btn" href="/mail">← Back to mail</a></p>
        </div>`,
      }));
    }
    const a = emails[0].applicant_id != null ? (repo.getApplicant(emails[0].applicant_id) ?? null) : null;
    if (a) {
      if (!repo.applicantVisibleTo(req.staff!, a)) return refuseScope(req, res, "/mail", "← Back to mail");
    } else if ((req.staff!.demo ?? 0) !== 0) {
      // Parked mail (no applicant) belongs to the live realm — demo accounts never see it.
      return refuseScope(req, res, "/mail", "← Back to mail");
    }
    repo.markThreadRead(tkey, orgId);
    const labels = repo.threadLabelState(tkey, orgId);
    const backUrl = mailBack(req.query.back, labels.bin ? "/mail?f=bin" : labels.spam ? "/mail?f=spam" : labels.archived ? "/mail?f=archive" : "/mail");
    res.send(mailThreadPage(c(req), { applicant: a, emails, tkey, labels, backUrl }));
  });

  /** Gmail conversation actions: star, important, spam, bin, unread. Labels
   *  live on the conversation; bin/spam are exclusive until restore. */
  const THREAD_ACTIONS: Record<string, { label: string; on: boolean } | { unread: true }> = {
    star: { label: "starred", on: true },
    unstar: { label: "starred", on: false },
    important: { label: "important", on: true },
    unimportant: { label: "important", on: false },
    spam: { label: "spam", on: true },
    notspam: { label: "spam", on: false },
    bin: { label: "bin", on: true },
    archive: { label: "archived", on: true },
    unarchive: { label: "archived", on: false },
    restore: { label: "restore", on: true },
    unread: { unread: true },
  };
  app.post("/mail/thread/:tkey/action", requireLogin, csrfCheck, (req, res) => {
    const tkey = String(req.params.tkey);
    const orgId = organizationId(req);
    const emails = repo.emailsForThread(tkey, orgId);
    if (!emails.length) return res.status(404).send("Conversation not found.");
    const a = emails[0].applicant_id != null ? (repo.getApplicant(emails[0].applicant_id) ?? null) : null;
    if (a) {
      if (!repo.applicantVisibleTo(req.staff!, a)) return refuseScope(req, res, "/mail", "← Back to mail");
    } else if ((req.staff!.demo ?? 0) !== 0) {
      // Parked mail (no applicant) belongs to the live realm — demo accounts never see it.
      return refuseScope(req, res, "/mail", "← Back to mail");
    }
    const action = THREAD_ACTIONS[String(req.body.action ?? "")];
    if (!action) return res.redirect(`/mail/thread/${encodeURIComponent(tkey)}`);
    const refBit = a ? ` (${a.ref_number})` : " (no case)";
    if ("unread" in action) {
      repo.markThreadUnread(tkey, orgId);
      repo.audit(a?.id ?? null, req.staff!.username, "mail_marked_unread", a?.ref_number ?? "no case");
      return res.redirect(mailBack(req.body.back, "/mail"));
    }
    repo.setThreadLabel(tkey, action.label, action.on, orgId);
    repo.audit(a?.id ?? null, req.staff!.username, "mail_label", `${action.label} ${action.on ? "added" : "removed"}${refBit}`);
    res.redirect(mailBack(req.body.back, `/mail/thread/${encodeURIComponent(tkey)}`));
  });

  // ── New-window composer ────────────────────────────────────────────────────
  // A standalone compose window: pick the recipient (scoped search), load a
  // template if wanted, edit, send. Same rules as every other send path —
  // scoping enforced on BOTH the open and the send, pack/banner come from the
  // chosen template, attachments recorded on the case history.
  const refuseScope = (req: Request, res: Response, backHref = "/compose", backLabel = "← Back to the composer"): void => {
    res.status(403).send(layout({
      title: "Outside your case types",
      institution: instName(req),
      user: req.staff,
      unread: repo.unreadCount(req.staff!.id, req.staff!.demo, repo.caseScopeFor(req.staff!)),
      csrf: req.csrfToken,
      content: `<div class="card" style="max-width:560px;margin:60px auto;text-align:center">
        <h1>This case is outside your assigned case types</h1>
        <p class="sub">You can only reach cases whose case type you handle. If this should be yours, ask an administrator to update your visibility scope.</p>
        <p><a class="btn" href="${backHref}">${backLabel}</a></p>
      </div>`,
    }));
  };
  /** Case id from the composer (query or body) — visibility-checked. */
  const composeCase = (req: Request, raw: unknown): ApplicantRow | null | "refused" => {
    const id = Number(raw);
    if (!Number.isFinite(id)) return null;
    const a = repo.getApplicant(id);
    if (!a) return null;
    // Realm guard, same order as the /case/:id choke point: a cross-realm
    // case is indistinguishable from one that does not exist — it is never
    // shown in the composer and never accepted on send.
    if (!sameRealm(req, a)) return null;
    if (!repo.applicantVisibleTo(req.staff!, a)) return "refused";
    return a;
  };

  app.get("/compose", requireLogin, (req, res) => {
    const caseId = req.query.case ? String(req.query.case) : "";
    const templateKey = req.query.template ? String(req.query.template) : undefined;
    if (caseId) {
      const a = composeCase(req, caseId);
      if (a === "refused") return refuseScope(req, res);
      if (a) {
        const tpl = templateKey ? repo.getTemplate(templateKey, organizationId(req)) : undefined;
        const rendered = tpl ? renderFor(a, tpl.subject, tpl.body) : undefined;
        return res.send(composeWindowPage(c(req), {
          applicant: a, templateKey: tpl?.key,
          subject: rendered?.subject, body: rendered?.body,
        }));
      }
    }
    const scope = repo.caseScopeFor(req.staff!);
    const q = req.query.q !== undefined ? String(req.query.q).trim() : undefined;
    const matches = repo.searchApplicants({
      q: q || undefined, demo: req.staff!.demo, caseTypes: scope, limit: 8,
    });
    res.send(composeWindowPage(c(req), { matches, q, templateKey }));
  });

  app.post("/compose", requireLogin, csrfCheck, async (req, res) => {
    const a = composeCase(req, req.body.case);
    if (a === "refused") return refuseScope(req, res);
    if (!a) return res.redirect("/compose");
    // Template choice happens via GET (chips re-render the draft); the POST
    // has exactly one job: send. The template only decides pack + banner.
    const tplKey = String(req.body.template ?? "");
    const tpl = tplKey ? repo.getTemplate(tplKey, organizationId(req)) : undefined;

    const subject = String(req.body.subject ?? "").trim();
    const body = String(req.body.body ?? "").trim();
    if (!subject || !body) {
      return res.send(composeWindowPage(c(req), {
        applicant: a, templateKey: tpl?.key, subject, body,
        error: "Both a subject and a message are needed before this can be sent.",
      }));
    }
    // Double-click protection, same 5 s window as /case/:id/send: this path
    // mints a fresh idempotency key per request, so without a guard two
    // clicks are two logical sends and the ledger cannot tell them apart.
    if (!sendGuardOk(`${req.staff!.id}:compose:${a.id}:${tplKey}:${subject}`)) {
      return res.redirect(backToCase(a.id, "Duplicate send ignored — that reply was just sent."));
    }
    const pack = packForTemplate(tpl?.attach_pack, a.id, req.staff!.username);
    const incompletePack = incompletePackMessage(pack);
    if (incompletePack) {
      return res.send(composeWindowPage(c(req), { applicant: a, templateKey: tpl?.key, subject, body, error: incompletePack }));
    }
    const composeKey = `composewin:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
    try {
      const outcome = await sendOrgMail(a, subject, body, {
        banner: tpl && tpl.include_banner === 0 ? null : emailBanner(repo, organizationId(req)),
        attachments: pack ? pack.files : [],
      }, { idempotencyKey: composeKey, actor: req.staff!.username });
      if (outcome.status === "ambiguous") {
        repo.audit(a.id, req.staff!.username, "delivery_outcome_uncertain",
          `manual compose reply "${subject}" send outcome unknown (${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`);
        return res.send(composeWindowPage(c(req), {
          applicant: a, templateKey: tpl?.key, subject, body,
          error: "The send outcome is unknown — the mail may already have been sent. Check the sent folder, then record the delivery outcome on the case before resending.",
        }));
      }
      if (outcome.status === "blocked") {
        return res.send(composeWindowPage(c(req), {
          applicant: a, templateKey: tpl?.key, subject, body,
          error: blockedDeliveryMessage(outcome),
        }));
      }
      if (outcome.status === "rejected") {
        repo.audit(a.id, req.staff!.username, "send_failed", outcome.message);
        return res.send(composeWindowPage(c(req), {
          applicant: a, templateKey: tpl?.key, subject, body,
          error: `Send failed: ${outcome.message}`,
        }));
      }
    } catch (e) {
      const unavailable = e instanceof MailDeliveryUnavailableError;
      repo.audit(a.id, req.staff!.username, unavailable ? "email_not_delivered" : "send_failed",
        unavailable ? `manual compose reply "${subject}" not sent because mail is not connected` : (e as Error).message);
      return res.send(composeWindowPage(c(req), {
        applicant: a, templateKey: tpl?.key, subject, body,
        error: unavailable ? "Mail is not connected — no reply was sent." : `Send failed: ${(e as Error).message}`,
      }));
    }
    repo.insertEmail({
      applicant_id: a.id, message_id: `composewin-${Date.now()}`, thread_id: a.thread_id, direction: "out",
      from_addr: "", to_addr: a.email_address, subject, body, category: null, auto: 0,
      at: new Date().toISOString(),
      attachments: pack ? pack.files.map((f) => f.filename) : [],
    });
    staffAction(req, a.id, "email_sent_manual", `new-window compose${tpl ? ` (${tpl.key})` : ""}: "${subject}"${pack ? ` (+${pack.label} pack, ${pack.files.length} file(s))` : ""}`);
    res.redirect(backToCase(a.id, `Reply sent to ${a.email_address}${pack ? ` with the ${pack.label} pack attached` : ""}.`));
  });

  app.get("/case/:id/compose", requireLogin, (req, res) => {
    const a = repo.getApplicant(Number(req.params.id));
    if (!a) return res.status(404).send("Case not found.");
    const tpl = repo.getTemplate(String(req.query.template ?? ""), organizationId(req));
    if (!tpl) return res.redirect(backToCase(a.id, "Unknown template."));
    const rendered = renderFor(a, tpl.subject, tpl.body);
    res.send(composePage(c(req), a, tpl, rendered));
  });

  app.post("/case/:id/compose", requireLogin, csrfCheck, async (req, res) => {
    const a = repo.getApplicant(Number(req.params.id));
    if (!a) return res.status(404).send("Case not found.");
    const tplKey = String(req.body.template ?? "");
    const tpl = repo.getTemplate(tplKey, organizationId(req));
    if (!tpl) return res.redirect(backToCase(a.id, "Unknown template."));
    const subject = String(req.body.subject ?? "").trim();
    const body = String(req.body.body ?? "").trim();
    if (!subject || !body) {
      const rendered = renderFor(a, subject || tpl.subject, body || tpl.body);
      return res.send(composePage(c(req), a, tpl, rendered, "Both a subject and a body are needed before this can be sent."));
    }
    // Double-click protection (see /compose): a fresh key per request needs
    // an explicit guard or a double-submit is two sends.
    if (!sendGuardOk(`${req.staff!.id}:casecompose:${a.id}:${tplKey}:${subject}`)) {
      return res.redirect(backToCase(a.id, "Duplicate send ignored — that reply was just sent."));
    }
    const pack = packForTemplate(tpl.attach_pack, a.id, req.staff!.username);
    const incompletePack = incompletePackMessage(pack);
    if (incompletePack) return res.redirect(backToCase(a.id, incompletePack));
    const composeKey = `compose:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
    try {
      const outcome = await sendOrgMail(a, subject, body, {
        banner: tpl.include_banner === 0 ? null : emailBanner(repo, organizationId(req)),
        attachments: pack ? pack.files : [],
      }, { idempotencyKey: composeKey, actor: req.staff!.username });
      if (outcome.status === "ambiguous") {
        repo.audit(a.id, req.staff!.username, "delivery_outcome_uncertain",
          `composed reply "${subject}" send outcome unknown (${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`);
        return res.redirect(backToCase(a.id, "The send outcome is unknown — the mail may already have been sent. Check the sent folder, then record the delivery outcome before resending."));
      }
      if (outcome.status === "blocked") return res.redirect(backToCase(a.id, blockedDeliveryMessage(outcome)));
      if (outcome.status === "rejected") {
        repo.audit(a.id, req.staff!.username, "send_failed", outcome.message);
        return res.redirect(backToCase(a.id, `Send failed: ${outcome.message}`));
      }
    } catch (e) {
      if (e instanceof MailDeliveryUnavailableError) {
        repo.audit(a.id, req.staff!.username, "email_not_delivered", `composed reply "${subject}" not sent because mail is not connected`);
        return res.redirect(backToCase(a.id, "Mail is not connected — no reply was sent."));
      }
      repo.audit(a.id, req.staff!.username, "send_failed", (e as Error).message);
      return res.redirect(backToCase(a.id, `Send failed: ${(e as Error).message}`));
    }
    repo.insertEmail({
      applicant_id: a.id, message_id: `compose-${Date.now()}`, thread_id: a.thread_id, direction: "out",
      from_addr: "", to_addr: a.email_address, subject, body, category: null, auto: 0, at: new Date().toISOString(),
      attachments: pack ? pack.files.map((f) => f.filename) : [],
    });
    staffAction(req, a.id, "email_sent_manual", `composed reply (${tpl.key}): "${subject}"${pack ? ` (+${pack.label} pack)` : ""}`);
    res.redirect(backToCase(a.id, `Reply sent to ${a.email_address}${pack ? ` with the ${pack.label} pack attached` : ""}.`));
  });

  app.post("/case/:id/note", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const body = String(req.body.body ?? "").trim();
    if (!body) return res.redirect(backToCase(id, "Note was empty — nothing saved."));
    repo.addNote(id, req.staff!.id, body);
    staffAction(req, id, "note_added", body.slice(0, 120));
    res.redirect(backToCase(id, "Note saved."));
  });

  app.post("/case/:id/assign", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const existing = requireCase(req, res, id);
    if (!existing) return;
    const staffId = req.body.staff_id ? Number(req.body.staff_id) : null;
    // An unknown staff id violates the assigned_to FK and would 500 —
    // validate before writing.
    if (staffId !== null && !repo.getStaff(staffId)) {
      return res.redirect(backToCase(id, "Unknown staff member — not assigned."));
    }
    repo.updateApplicant(id, { assigned_to: staffId });
    const updated = requireCase(req, res, id);
    if (!updated) return;
    const who = staffId ? repo.getStaff(staffId)?.display_name : "nobody";
    staffAction(req, id, "case_assigned", `assigned to ${who}`);
    if (staffId) repo.notify("assignment", `${updated.ref_number} assigned to you`, id, staffId);
    // Assigning from the Register returns to the Register (same filters, same
    // page) instead of yanking the operator into the case file.
    if (String(req.body.from ?? "") === "register") {
      const qs = typeof req.body.return_qs === "string" && req.body.return_qs.startsWith("?") ? req.body.return_qs : "";
      return res.redirect(`/cases${qs}`);
    }
    res.redirect(backToCase(id, `Assigned to ${who ?? "nobody"}.`));
  });

  app.post("/case/:id/priority", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const p = String(req.body.priority ?? "normal");
    if (["normal", "high", "urgent"].includes(p)) {
      repo.updateApplicant(id, { priority: p as never });
      staffAction(req, id, "priority_changed", `priority → ${p}`);
      return res.redirect(backToCase(id, `Priority set to ${p}.`));
    }
    res.redirect(backToCase(id, "Unknown priority — nothing changed."));
  });

  /**
   * Re-categorise the latest incoming email after review (managers/admins).
   * Audit-logged; the next sync routes its documents with the new category.
   */
  app.post("/case/:id/category", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const a = repo.getApplicant(id);
    if (!a) return res.status(404).send("Case not found.");
    const cat = String(req.body.category ?? "");
    if (!(cat in EMAIL_CATEGORY_LABELS)) {
      return res.redirect(backToCase(id, "Unknown category — nothing changed."));
    }
    if (!repo.updateLatestEmailCategory(id, cat as EmailCategory)) {
      return res.redirect(backToCase(id, "No incoming email to re-categorise yet."));
    }
    staffAction(req, id, "category_changed", `latest incoming email → ${cat}`);
    res.redirect(backToCase(id, `Latest email re-categorised as ${EMAIL_CATEGORY_LABELS[cat as EmailCategory]}.`));
  });

  // Dead-letter queue: retry puts a parked message back in front of the next
  // sync; drop removes it for good (the sender will have to email again).
  app.post("/config/dead-letter/retry", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const back = (m: string) => `/config?tab=requirements&msg=${encodeURIComponent(m)}#deadletters`;
    const orgId = ownOrganizationId(req);
    const demo = req.staff!.demo ?? 0;
    const d = repo.getDeadLetter(Number(req.body.id ?? 0), orgId, demo);
    if (!d) return res.redirect(back("That parked message no longer exists."));
    repo.resetDeadLetter(d.id, orgId, demo);
    // Dedupe is per CONNECTION: clearing this organization's claim must not
    // re-open the same message id for another organization.
    repo.unmarkProcessed(d.message_id, orgId);
    repo.audit(null, req.staff!.username, "dead_letter_retry", `organization ${orgId}: message ${d.message_id} ("${d.subject}") re-queued for ingestion`);
    res.redirect(back(`"${d.subject || d.message_id}" will be retried on the next sync.`));
  });

  app.post("/config/dead-letter/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const back = (m: string) => `/config?tab=requirements&msg=${encodeURIComponent(m)}#deadletters`;
    const orgId = ownOrganizationId(req);
    const demo = req.staff!.demo ?? 0;
    const d = repo.getDeadLetter(Number(req.body.id ?? 0), orgId, demo);
    if (!d) return res.redirect(back("That parked message no longer exists."));
    repo.removeDeadLetter(d.id, orgId, demo);
    repo.audit(null, req.staff!.username, "dead_letter_dropped", `organization ${orgId}: message ${d.message_id} ("${d.subject}") dropped by staff`);
    res.redirect(back(`"${d.subject || d.message_id}" was dropped.`));
  });

  // Investigation hold: parks a message outside the retention purge while a
  // human works it. Same guardrails as retry/drop — admin, CSRF, org+demo
  // scoping, redirect back to the parked-mail card, audit with org+message id.
  app.post("/config/dead-letter/hold", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const back = (m: string) => `/config?tab=requirements&msg=${encodeURIComponent(m)}#deadletters`;
    const orgId = ownOrganizationId(req);
    const demo = req.staff!.demo ?? 0;
    const d = repo.getDeadLetter(Number(req.body.id ?? 0), orgId, demo);
    if (!d) return res.redirect(back("That parked message no longer exists."));
    const raw = String(req.body.hold ?? "");
    if (raw !== "1" && raw !== "0") return res.redirect(back("Unknown hold state — nothing changed."));
    const hold = raw === "1";
    repo.setDeadLetterHold(d.id, hold, orgId, demo);
    repo.audit(null, req.staff!.username, hold ? "dead_letter_hold_set" : "dead_letter_hold_cleared",
      `organization ${orgId}: message ${d.message_id} ("${d.subject}") ${hold ? "placed on investigation hold" : "released from investigation hold"}`);
    res.redirect(back(hold ? `"${d.subject || d.message_id}" is on investigation hold.` : `"${d.subject || d.message_id}" hold released.`));
  });

  /**
   * The Register. Renders the redesigned screen from live data; every filter is
   * a query parameter so refresh, back and deep links all work.
   */
  app.get("/cases", requireLogin, (req, res) => {
    const ctx = c(req);
    res.send(registerPage({
      repo, user: ctx.user, institution: ctx.institution, csrf: ctx.csrf, theme: ctx.theme, mode: ctx.mode,
      mailDelivers: ctx.mailDelivers, gmailConfigured: ctx.gmailConfigured,
    }, {
      stage: req.query.stage ? String(req.query.stage) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      assess: req.query.assess ? String(req.query.assess) : undefined,
      owner: req.query.owner ? String(req.query.owner) : undefined,
      caseType: req.query.caseType ? String(req.query.caseType) : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
    }));
  });

  app.post("/case/:id/outcome", requireLogin, requirePermission("record_outcome"), csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const a = requireCase(req, res, id);
    if (!a) return;
    const outcome = String(req.body.outcome ?? "");
    const reason = String(req.body.reason ?? "").trim();
    if (!["approved_after_review", "not_approved", "undecided"].includes(outcome)) return res.redirect(backToCase(id, "Unknown outcome — nothing changed."));
    if (!reason || reason.length > 2000) return res.redirect(backToCase(id, "A reason of 1–2000 characters is required for every human outcome."));
    repo.recordHumanOutcome(id, {
      outcome: outcome as "approved_after_review" | "not_approved" | "undecided",
      actor: req.staff!.username,
      reason,
    });
    res.redirect(backToCase(id, "Human outcome recorded."));
  });

  /**
   * Phase D2 (Q7 step 1) — the routing safety valve: a person moves a case to
   * the right case type when the sender or the machine put it in the wrong one.
   *
   * It changes configuration context and nothing else. No mail is sent, no
   * workflow rule fires, and no verdict is recomputed: the case adopts the new
   * type's checklist and rules (re-frozen, so what staff see and what the next
   * evaluation uses agree), while the recorded verdict stays exactly as a human
   * or the pipeline left it until somebody presses Re-evaluate. The settled
   * owner choice is freeze-only: do not re-evaluate automatically (see
   * BUGS.md#resolved-product-decisions).
   */
  app.post("/case/:id/case-type", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const a = requireCase(req, res, id);
    if (!a) return;
    // The target must be one of THIS case's organization's types: a forged id
    // must never move a case into another tenant's configuration.
    const caseOrg = a.organization_id ?? organizationId(req);
    const target = repo.listCaseTypes(caseOrg).find((t) => t.id === Number(req.body.case_type_id));
    if (!target) return res.redirect(backToCase(id, "Unknown case type for this organization — nothing changed."));
    const before = repo.caseTypeForCase(id);
    if (before?.id === target.id) return res.redirect(backToCase(id, `This case is already ${target.name} — nothing changed.`));
    repo.updateCase(id, { case_type_id: target.id });
    const updated = requireCase(req, res, id);
    if (!updated) return;
    repo.reFreezeCaseConfig(updated);
    repo.audit(id, req.staff!.username, "case_type_changed",
      `${before?.code ?? "unconfigured"} → ${target.code}; checklist re-frozen, verdict unchanged, nothing sent`);
    res.redirect(backToCase(id, `Moved to ${target.name}. Its checklist and rules apply from here; the recorded verdict predates the change — use Re-evaluate to recompute it. Nothing was sent.`));
  });

  app.post("/case/:id/reevaluate", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const a = requireCase(req, res, id);
    if (!a) return;
    if (String(req.body.upgrade ?? "") === "1") {
      if (!repo.hasPermission(req.staff!.id, "publish_rules")) return res.status(403).send("Publishing permission is required to upgrade a case configuration.");
      repo.reFreezeCaseConfig(a);
      repo.audit(id, req.staff!.username, "case_config_upgraded", "Explicitly adopted current configuration; outcomes are unchanged");
    }
    try {
      const report = evaluateStoredCase(repo, id);
      res.redirect(backToCase(id, `Evidence re-evaluated: ${report.result}. Outcome unchanged.`));
    } catch (error) {
      res.redirect(backToCase(id, `Could not evaluate: ${(error as Error).message}`));
    }
  });

  /**
   * Record the axis values a case is assessed against, then re-freeze its
   * checklist against the current configuration.
   *
   * Axes are how one case type serves several situations ("a Kenyan applicant
   * needs a KRA PIN, an international applicant needs a visa"). Without a
   * selection recorded, every slot applies — so this is additive and a tenant
   * that never defines an axis is entirely unaffected.
   */
  app.post("/case/:id/axes", requireLogin, csrfCheck, (req, res) => {
    const id = Number(req.params.id);
    const a = requireCase(req, res, id);
    if (!a) return;
    const type = repo.caseTypeForCase(id);
    if (!type) return res.redirect(backToCase(id, "Give this case a case type before setting its axes — nothing changed."));
    const axes = repo.listOrganizationDocumentAxes(a.organization_id ?? organizationId(req));
    const selections: Record<string, string> = {};
    for (const axis of axes) {
      const raw = String((req.body as Record<string, unknown>)[`axis_${axis.key}`] ?? "").trim();
      if (raw && axis.values.includes(raw)) selections[axis.key] = raw;
    }
    const before = repo.axisSelections(a);
    const changed = JSON.stringify(before) !== JSON.stringify(selections);
    if (changed) {
      repo.setAxisSelections(id, selections);
      const updated = requireCase(req, res, id);
      if (!updated) return;
      // Re-freeze so the checklist this case is measured against matches the
      // selection, exactly as changing a case type does. The verdict is left
      // alone: evidence is re-derived by the Re-evaluate action, never here.
      repo.reFreezeCaseConfig(updated);
      repo.audit(id, req.staff!.username, "case_axes_changed",
        `${JSON.stringify(before)} → ${JSON.stringify(selections)}; checklist re-frozen, outcome unchanged`);
    }
    res.redirect(backToCase(id, changed
      ? "Axes updated — the checklist now shows only the slots that apply to this case. The recorded outcome is untouched; use Re-evaluate to re-check the evidence."
      : "Axes unchanged."));
  });

  app.post("/config/reevaluate-open", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    let checked = 0;
    let failed = 0;
    for (const row of repo.listCasesForStaff(req.staff!).filter((a) => a.lifecycle !== "completed")) {
      try { evaluateStoredCase(repo, row.id); checked++; }
      catch { failed++; }
    }
    repo.audit(null, req.staff!.username, "cases_reevaluated", `checked=${checked}; failed=${failed}; organization=${organizationId(req)}`);
    res.redirect(`/config?tab=requirements&msg=${encodeURIComponent(`Re-evaluated ${checked} open cases; ${failed} require configuration repair. No outcomes changed.`)}`);
  });

  // ── Team performance (staff listener) ────────────────────────────────────

  app.get("/team", requireLogin, (_req, res) => res.redirect("/staff"));

  // ── Notifications ────────────────────────────────────────────────────────

  app.get("/notifications", requireLogin, (req, res) => {
    // Alerts now live on the Overview page; opening the old link still clears them.
    repo.markNotificationsRead(req.staff!.id, organizationId(req), req.staff!.demo ?? 0, repo.caseScopeFor(req.staff!));
    res.redirect("/#alerts");
  });

  app.post("/notifications/read-all", requireLogin, csrfCheck, (req, res) => {
    repo.markNotificationsRead(req.staff!.id, organizationId(req), req.staff!.demo ?? 0, repo.caseScopeFor(req.staff!));
    res.redirect("/#alerts");
  });

  // ── Account (self-service, every signed-in user) ─────────────────────────

  app.get("/account", requireLogin, (req, res) =>
    res.send(accountPage(c(req), req.query.msg ? String(req.query.msg) : undefined))
  );

  const accountMsg = (m: string) => `/account?msg=${encodeURIComponent(m)}`;

  // M-2: the same normalization + pattern as /setup and /staff/add. (This
  // route previously accepted ANY string of 3+ characters — spaces, upper
  // case, symbols — so the account it produced could not be re-typed
  // consistently anywhere else.)
  app.post("/account/username", requireLogin, csrfCheck, (req, res) => {
    const next = normalizeUsername(req.body.username);
    if (!USERNAME_RE.test(next)) {
      return res.redirect(accountMsg("Usernames: 2-32 characters — letters, digits, dots, dashes."));
    }
    const clash = repo.getStaffByUsername(next);
    if (clash && clash.id !== req.staff!.id) return res.redirect(accountMsg(`“${next}” is already taken by another account.`));
    repo.setStaffUsername(req.staff!.id, next);
    repo.audit(null, next, "account_username_changed", `was “${req.staff!.username}”`);
    res.redirect(accountMsg("Username updated."));
  });

  /**
   * Let a person correct the name colleagues see.
   *
   * The display name was set once at account creation and could never be
   * changed again — not by its owner, not by an administrator — so a typo
   * followed someone through every queue, report and audit entry for good.
   */
  app.post("/account/display-name", requireLogin, csrfCheck, (req, res) => {
    const name = String(req.body.display_name ?? "").trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 80) return res.redirect(accountMsg("Your name must be 2–80 characters — nothing changed."));
    const before = req.staff!.display_name;
    if (name === before) return res.redirect(accountMsg("That is already your name."));
    repo.setStaffDisplayName(req.staff!.id, name);
    repo.audit(null, req.staff!.username, "account_display_name_changed", `“${before}” → “${name}”`);
    res.redirect(accountMsg(`Your name is now “${name}”.`));
  });

  app.post("/account/password", requireLogin, csrfCheck, (req, res) => {
    const me = repo.getStaffByUsername(req.staff!.username);
    if (!me) return res.redirect(accountMsg("Account not found."));
    const current = String(req.body.current ?? "");
    const next = String(req.body.next ?? "");
    const confirm = String(req.body.confirm ?? "");
    if (!verifyPassword(current, me.password_hash)) return res.redirect(accountMsg("Your current password was incorrect."));
    if (next.length < 8) return res.redirect(accountMsg("New password must be at least 8 characters."));
    if (next !== confirm) return res.redirect(accountMsg("New passwords did not match."));
    repo.setStaffPassword(me.id, hashPassword(next));
    // End every OTHER session for this member: a password change is the
    // remedy when a session token may be compromised, so a stolen session
    // must not outlive it — the same rule every other credential-change
    // path already follows. The session that made the change survives.
    const ended = repo.purgeStaffSessions(me.id, req.sessionId);
    repo.audit(null, me.username, "account_password_changed", `self-service password change; ${ended} other session(s) ended`);
    res.redirect(accountMsg("Password changed."));
  });

  app.post("/account/theme", requireLogin, csrfCheck, (req, res) => {
    // Modes are stored by name; legacy light/dark values map to paper/obsidian.
    const requested = String(req.body.theme ?? "");
    const t = requested === "ember" || requested === "obsidian" || requested === "paper"
      ? requested
      : requested === "dark" ? "obsidian" : "paper";
    res.setHeader("Set-Cookie", `theme=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 86400}`);
    res.redirect(accountMsg(`Theme set to ${t} mode.`));
  });

  // ── Admin security console (strictly the active tenant; read-only) ────────
  app.get("/admin/security", requireLogin, requireRole("admin"), (req, res) => {
    const ownOrganizationId = organizationId(req);
    const requestedOrganizationId = req.query.organization_id;
    // There is deliberately no tenant selector on this page. Reject an
    // attempted cross-organization override instead of trusting a URL value.
    if (requestedOrganizationId !== undefined
      && (!/^\d+$/.test(String(requestedOrganizationId)) || Number(requestedOrganizationId) !== ownOrganizationId)) {
      return res.status(404).send("Security records not found.");
    }
    return res.send(securityConsolePage(c(req)));
  });

  // ── Platform console (installation owner) ────────────────────────────────
  //
  // A distinct capability from the tenant `admin` role: provision institutions,
  // suspend/reactivate them, inspect connection health, and hand out one-time
  // reset codes. Counts and status only — applicant content stays inside the
  // tenant, reachable through the audited tenant switcher for support.
  const platformView = (
    req: Request,
    message?: string,
    issued?: { username: string; code: string },
    geminiMessage?: string,
  ): string => platformPage({
    repo,
    user: req.staff!,
    csrf: req.csrfToken ?? "",
    theme: req.theme,
    mode: req.mode,
    message,
    issued,
    geminiMessage,
  });

  app.get("/platform", requireLogin, requirePlatformAdmin, (req, res) => {
    setNoStore(res);
    res.send(platformView(req, req.query.msg ? String(req.query.msg) : undefined));
  });


  // ── Platform: installation-level integrations and held mail ──────────────
  //
  // These are the ONLY places a credential or address shared by every tenant
  // is changed, and all of them require the platform capability. No tenant
  // admin reaches them by being organization 1.

  app.post("/platform/gemini", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const key = String(req.body.gemini_api_key ?? "").trim();
    if (!key) return res.send(platformView(req, undefined, undefined, "No key entered — the existing key was kept."));
    try {
      repo.setPlatformSecret("gemini_api_key", key);
    } catch (error) {
      return res.status(400).send(platformView(req, undefined, undefined,
        `Credential not saved: ${(error as Error).message}`));
    }
    rebuildAdapters();
    repo.audit(null, req.staff!.username, "platform_gemini_key_changed", "installation-wide document AI credential saved; no provider request was made");
    res.redirect("/platform?msg=" + encodeURIComponent("Document AI credential saved. Provider calls remain gated by the approved runtime policy.") + "#installation");
  });

  // Platform-managed Groq credential. No provider probe, no policy change.
  app.post("/platform/groq", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const key = String(req.body.groq_api_key ?? "").trim();
    if (!key) return res.send(platformView(req, undefined, undefined, "No key entered — the existing key was kept."));
    try {
      repo.setPlatformSecret("groq_api_key", key);
    } catch (error) {
      return res.status(400).send(platformView(req, undefined, undefined,
        `Credential not saved: ${(error as Error).message}`));
    }
    rebuildAdapters();
    repo.audit(null, req.staff!.username, "platform_groq_key_changed", "installation-wide Groq credential saved; no provider request was made");
    res.redirect("/platform?msg=" + encodeURIComponent("Groq credential saved. Provider calls remain gated by the approved runtime policy.") + "#installation");
  });

  // Platform-managed Cloud Vision credential (OCR fallback). No provider
  // probe and no policy change: the adapter resolves this credential per
  // call, so no adapter rebuild is needed. Paid usage stays disabled.
  app.post("/platform/cloud-vision", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const key = String(req.body.cloud_vision_api_key ?? "").trim();
    if (!key) return res.send(platformView(req, undefined, undefined, "No key entered — the existing key was kept."));
    try {
      repo.setPlatformSecret("cloud_vision_api_key", key);
    } catch (error) {
      return res.status(400).send(platformView(req, undefined, undefined,
        `Credential not saved: ${(error as Error).message}`));
    }
    repo.audit(null, req.staff!.username, "platform_cloud_vision_key_changed", "installation-wide Cloud Vision credential saved; no provider request was made");
    res.redirect("/platform?msg=" + encodeURIComponent("Cloud Vision credential saved. It is used only for opted-in workspaces within the free allowance; paid usage remains disabled.") + "#installation");
  });

  app.post("/platform/public-origin", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const raw = String(req.body.public_origin ?? "").trim();
    if (!raw) {
      repo.setSetting("gmail_public_base_url", "");
      repo.audit(null, req.staff!.username, "platform_public_origin_cleared", "public origin now derived from the request host");
      return res.redirect("/platform?msg=" + encodeURIComponent("Public origin cleared — it will be derived from the request host.") + "#installation");
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return res.send(platformView(req, undefined, undefined, "That is not a valid URL."));
    }
    if (parsed.protocol !== "https:" && process.env.ALLOW_INSECURE_PUBLIC_URL !== "1") {
      return res.send(platformView(req, undefined, undefined, "The public origin must be https:// (set ALLOW_INSECURE_PUBLIC_URL=1 only for local testing)."));
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      return res.send(platformView(req, undefined, undefined, "Use just the origin, e.g. https://console.example.org — no path."));
    }
    repo.setSetting("gmail_public_base_url", parsed.origin);
    repo.audit(null, req.staff!.username, "platform_public_origin_changed", parsed.origin);
    res.redirect("/platform?msg=" + encodeURIComponent(`Public origin pinned to ${parsed.origin}.`) + "#installation");
  });

  app.post("/platform/held/release", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const holdId = Number(req.body.hold_id);
    const target = Number(req.body.organization_id);
    const hold = repo.listIntakeHolds(200).find((row) => row.id === holdId);
    if (!hold) return res.send(platformView(req, "That held message no longer exists."));
    if (!Number.isInteger(target) || !repo.getOrganization(target)) {
      return res.send(platformView(req, "Choose an institution to release the message to."));
    }
    repo.releaseIntakeHold(holdId, target, req.staff!.username);
    repo.audit(null, req.staff!.username, "platform_intake_hold_released",
      `${hold.provider} ${hold.messageId} → organization #${target}`);
    res.redirect("/platform?msg=" + encodeURIComponent("Released. The message is processed on that institution's next sync; it was never visible before now.") + "#held");
  });

  app.post("/platform/held/discard", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const holdId = Number(req.body.hold_id);
    const hold = repo.listIntakeHolds(200).find((row) => row.id === holdId);
    if (!hold) return res.send(platformView(req, "That held message no longer exists."));
    repo.discardIntakeHold(holdId, req.staff!.username);
    repo.audit(null, req.staff!.username, "platform_intake_hold_discarded", `${hold.provider} ${hold.messageId}`);
    res.redirect("/platform?msg=" + encodeURIComponent("Held message discarded — it was never processed.") + "#held");
  });

  app.post("/platform/organizations/create", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    setNoStore(res);
    const name = String(req.body.name ?? "").trim();
    const refPrefix = String(req.body.ref_prefix ?? "").trim().toUpperCase();
    const adminUsername = normalizeUsername(String(req.body.admin_username ?? ""));
    const adminDisplayName = String(req.body.admin_display_name ?? "").trim();
    const refuse = (m: string) => res.status(400).send(platformView(req, m));
    if (name.length < 2 || name.length > 120) return refuse("Institution name must be 2–120 characters.");
    if (!/^[A-Z]{1,8}$/.test(refPrefix)) return refuse("Reference prefix must be 1–8 letters.");
    if (!USERNAME_RE.test(adminUsername)) return refuse("Administrator username: 2–32 characters — letters, digits, dots, dashes, underscores.");
    if (adminDisplayName.length < 2 || adminDisplayName.length > 80) return refuse("Administrator name must be 2–80 characters.");
    if (repo.getStaffByUsername(adminUsername)) return refuse(`Username “${adminUsername}” is already taken.`);
    try {
      const created = repo.db.transaction(() => {
        const organization = repo.createOrganization({ name, refPrefix });
        seedStarterTemplates(repo, organization.id);
        // The operator never chooses the customer's password: an unguessable
        // placeholder is set and the administrator replaces it with a one-time
        // code the operator hands over out of band.
        repo.createStaff(
          adminUsername,
          adminDisplayName,
          hashPassword(crypto.randomBytes(32).toString("hex")),
          "admin",
          false,
          organization.id,
        );
        const admin = repo.getStaffByUsername(adminUsername)!;
        const code = repo.issueResetCode(admin.id, req.staff!.username);
        repo.audit(null, req.staff!.username, "platform_organization_created",
          `${organization.name} (#${organization.id}) with administrator ${adminUsername}`);
        return { organization, code };
      })();
      return res.send(platformView(
        req,
        `Institution “${created.organization.name}” created. Hand the code below to its administrator.`,
        { username: adminUsername, code: created.code },
      ));
    } catch (e) {
      return refuse(`Institution was not created: ${(e as Error).message}`);
    }
  });

  app.post("/platform/organizations/suspend", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.organization_id);
    const organization = Number.isSafeInteger(id) ? repo.getOrganization(id) : undefined;
    if (!organization) return res.status(404).send(platformView(req, "Unknown institution."));
    const reason = String(req.body.reason ?? "").trim().slice(0, 200) || "Suspended by the platform operator";
    repo.setOrganizationSuspended(id, reason);
    // An already-open browser must stop working too, not just new logins.
    const ended = repo.purgeOrganizationSessions(id);
    // BILLING POLICY (explicit): suspension stops future renewal charges as
    // well as product access. Charging a suspended customer is indefensible,
    // so the subscription is scheduled to cancel at period end in the same
    // operation. Reactivation does NOT silently restart billing — the customer
    // re-enables it from Billing, which keeps consent unambiguous.
    let billingNote = "billing: nothing scheduled (no active subscription)";
    try {
      const billing = new BillingRepository(repo.db);
      const before = billing.get(id);
      if (before && !["canceled", "expired", "card_required"].includes(before.status)) {
        const after = billing.requestCancelAtPeriodEnd(id, `platform:${req.staff!.username}`, new Date().toISOString());
        billingNote = `billing: future renewal canceled (${after.status})`;
      }
    } catch (error) {
      billingNote = `billing: cancellation not applied (${(error as Error).message})`;
      log(`platform: suspension billing cancel failed for organization #${id}`, "warn");
    }
    repo.audit(null, req.staff!.username, "platform_organization_suspended",
      `${organization.name} (#${id}): ${reason}; ${ended} session(s) ended; ${billingNote}`);
    return res.redirect(`/platform?msg=${encodeURIComponent(`${organization.name} is suspended. ${ended} open session(s) ended; data retained.`)}`);
  });

  app.post("/platform/organizations/reactivate", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.organization_id);
    const organization = Number.isSafeInteger(id) ? repo.getOrganization(id) : undefined;
    if (!organization) return res.status(404).send(platformView(req, "Unknown institution."));
    repo.setOrganizationSuspended(id, null);
    repo.audit(null, req.staff!.username, "platform_organization_reactivated", `${organization.name} (#${id})`);
    return res.redirect(`/platform?msg=${encodeURIComponent(`${organization.name} is active again.`)}`);
  });

  // P3: platform-owner AI pause/resume. This writes only the workspace's
  // `ai_paused` setting — the gateway and deferred worker already enforce it
  // before any new dispatch. In-flight provider calls finish and settle
  // normally; queued work stays queued; existing credit/provider reservations
  // are neither released nor rewritten.
  app.post("/platform/organizations/ai-pause", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.organization_id);
    const organization = Number.isSafeInteger(id) ? repo.getOrganization(id) : undefined;
    if (!organization) return res.status(404).send(platformView(req, "Unknown institution."));
    const rawPaused = String(req.body.ai_paused ?? "").trim();
    if (rawPaused !== "1" && rawPaused !== "0") {
      return res.status(400).send(platformView(req, "AI pause state must be 1 (pause) or 0 (resume)."));
    }
    const paused = rawPaused === "1";
    repo.setOrganizationSetting(id, "ai_paused", paused ? "1" : "0");
    repo.audit(null, req.staff!.username, paused ? "platform_organization_ai_paused" : "platform_organization_ai_resumed",
      `${organization.name} (#${id}): ${paused ? "new AI dispatch paused by the platform operator; existing reservations retained" : "AI dispatch resumed by the platform operator"}`);
    return res.redirect(`/platform?msg=${encodeURIComponent(paused
      ? `${organization.name}: new AI dispatch is paused. Local processing and existing reservations are unaffected.`
      : `${organization.name}: AI dispatch resumed.`)}#institutions`);
  });

  // Operator discount on the current USD plan price. Setting one updates the
  // agreed-charge snapshot on any USD-terms subscription in the same
  // transaction, so FUTURE charges (renewals/recovery) use the discounted
  // price; amounts already paid and in-flight checkout snapshots are never
  // rewritten. An empty/0 percent clears the discount back to list price.
  app.post("/platform/organizations/discount", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.organization_id);
    const organization = Number.isSafeInteger(id) ? repo.getOrganization(id) : undefined;
    if (!organization) return res.status(404).send(platformView(req, "Unknown institution."));
    const raw = String(req.body.discount_percent ?? "").trim();
    let percent: number | null = null;
    if (raw !== "" && raw !== "0") {
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 90) {
        return res.status(400).send(platformView(req, "Discount must be a whole percent between 1 and 90 (or empty to remove it)."));
      }
      percent = parsed;
    }
    new BillingRepository(repo.db).setOrganizationDiscountPercent(id, percent);
    repo.audit(null, req.staff!.username, percent === null ? "platform_discount_removed" : "platform_discount_set",
      `${organization.name} (#${id})${percent === null ? "" : `: ${percent}% off the USD plan price`}`);
    const msg = percent === null
      ? `Discount removed for ${organization.name} — future charges return to list price.`
      : `${percent}% operator discount set for ${organization.name} — future charges use the discounted price.`;
    return res.redirect(`/platform?msg=${encodeURIComponent(msg)}#institutions`);
  });

  app.post("/platform/admins/grant", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const username = normalizeUsername(String(req.body.username ?? ""));
    const member = username ? repo.getStaffByUsername(username) : undefined;
    const refuse = (m: string) => res.status(400).send(platformView(req, m));
    if (!member) return refuse("No such account.");
    if (member.role !== "admin") return refuse("Platform administration is limited to administrator accounts.");
    if (Boolean(member.is_platform_admin)) return refuse(`${member.username} is already a platform administrator.`);
    repo.setPlatformAdmin(member.id, true);
    repo.audit(null, req.staff!.username, "platform_admin_granted", member.username);
    return res.redirect(`/platform?msg=${encodeURIComponent(`${member.username} can now administer the installation.`)}`);
  });

  app.post("/platform/admins/revoke", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.staff_id);
    const member = Number.isSafeInteger(id) ? repo.getStaff(id) : undefined;
    const refuse = (m: string) => res.status(400).send(platformView(req, m));
    if (!member || !Boolean(member.is_platform_admin)) return refuse("Not a platform administrator.");
    if (member.id === req.staff!.id) return refuse("You cannot revoke your own platform access.");
    if (repo.platformAdminCount() <= 1) return refuse("At least one platform administrator must remain.");
    repo.setPlatformAdmin(member.id, false);
    repo.audit(null, req.staff!.username, "platform_admin_revoked", member.username);
    return res.redirect(`/platform?msg=${encodeURIComponent(`${member.username} is no longer a platform administrator.`)}`);
  });

  app.post("/platform/reset-code", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const id = Number(req.body.organization_id);
    const organization = Number.isSafeInteger(id) ? repo.getOrganization(id) : undefined;
    if (!organization) return res.status(404).send(platformView(req, "Unknown institution."));
    const admin = repo.listStaff(id).find((member) => member.role === "admin" && member.active === 1);
    if (!admin) return res.status(400).send(platformView(req, `${organization.name} has no active administrator to reset.`));
    const code = repo.issueResetCode(admin.id, req.staff!.username);
    repo.audit(null, req.staff!.username, "platform_reset_code_issued", `${organization.name}: ${admin.username}`);
    return res.send(platformView(req, `Reset code issued for ${organization.name}.`, { username: admin.username, code }));
  });

  // ── Settings (manager+) ──────────────────────────────────────────────────

  // 'it' role: cases + configuration, but not staff management.
  app.get("/settings", requireLogin, requireRole("admin"), (req, res) =>
    res.send(settingsPage(
      c(req),
      req.query.msg ? String(req.query.msg) : undefined,
      gmailRedirectUri(repo, req.protocol, req.get("host") ?? "localhost"),
      publicOrigin(repo, req.protocol, req.get("host") ?? "localhost"),
      // Issued on demand so a tenant that predates this feature gets a key the
      // first time its admin opens the page — no migration, no redeploy. An
      // install with no organization yet has no tenant to issue one for.
      repo.getOrganization(organizationId(req)) ? repo.ensureWebhookIngestKey(organizationId(req)) : null
    ))
  );

  app.get("/ai-usage", requireLogin, requireRole("admin"), (req, res) => {
    setNoStore(res);
    const orgId = req.staff!.organization_id;
    if (!orgId || req.staff!.demo || repo.getStaff(req.staff!.id)?.organization_id !== orgId) {
      return res.status(403).send(aiUsageUnavailablePage(c(req)));
    }
    const runtime = ctx.adapters.aiRuntime;
    const balance = runtime?.credits.balance(orgId) ?? {
      currency: "XXX", available: 0, reserved: 0, used: 0, includedRemaining: 0, purchasedRemaining: 0,
      reversalDebt: 0, paymentHold: false, nextExpiryAt: null, spendingAllowed: false,
    };
    const utcNow = new Date();
    const dayStart = new Date(Date.UTC(utcNow.getUTCFullYear(), utcNow.getUTCMonth(), utcNow.getUTCDate())).toISOString();
    const dailyRequests = Number((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_usage_events WHERE organization_id=? AND datetime(created_at)>=datetime(?)`)
      .get(orgId, dayStart) as { n: number }).n);
    const planUsage = getPlanUsage(repo.db, orgId, utcNow);
    const operations = repo.db.prepare(`SELECT operation_id,created_at,task,status,provider,model,usage_state,input_tokens,output_tokens,
      actual_cost_minor,cost_currency,customer_credits_reserved,customer_credits_settled,error_code
      FROM ai_operations WHERE organization_id=? ORDER BY id DESC LIMIT 50`).all(orgId) as Array<{
        operation_id: string; created_at: string; task: string; status: string; provider: string; model: string; usage_state: "known" | "unknown";
        input_tokens: number | null; output_tokens: number | null; actual_cost_minor: number | null; cost_currency: string | null;
        customer_credits_reserved: number; customer_credits_settled: number; error_code: string | null;
      }>;
    const unknownOperations = Number((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_provider_budget_reservations
      WHERE organization_id=? AND status='unknown'`).get(orgId) as { n: number }).n);
    const providerReady = Boolean(runtime && runtime.config.enabled && runtime.providers.size > 0);
    const data = {
      enabled: providerReady,
      disabledReason: providerReady ? null : runtime?.config.disabledReason ?? (runtime ? "provider_credentials_missing" : "policy_not_configured"),
      currency: balance.currency,
      creditBalance: balance,
      commerce: workspaceCreditUsage(repo, orgId, req.staff!.id, runtime, utcNow),
      monthlyRequests: planUsage.used.monthlyAiCalls,
      monthlyLimit: enforcePlanLimits() && planUsage.limits.monthlyAiCalls > 0 ? planUsage.limits.monthlyAiCalls : null,
      dailyRequests,
      dailyLimit: providerReady ? runtime!.config.policy.maxProviderRequestsPerOrganizationPerDay : null,
      unknownOperations,
      recentOperations: operations.map((row) => ({
        operationId: row.operation_id, createdAt: row.created_at, task: row.task, status: row.status,
        provider: row.provider, model: row.model, usageState: row.usage_state, inputTokens: row.input_tokens,
        outputTokens: row.output_tokens, actualCostMinor: row.actual_cost_minor, costCurrency: row.cost_currency,
        creditsReserved: row.customer_credits_reserved, creditsSettled: row.customer_credits_settled, errorCode: row.error_code,
      })),
      queue: runtime?.gateway.queuedTasks(orgId, 100).map((row) => ({
        id: row.id, task: row.task, status: row.status, reasonCode: row.reason_code, inputBytes: row.input_bytes, createdAt: row.created_at,
      })) ?? [],
      workspaceAi: (() => {
        const state = workspaceAiState(repo, orgId);
        return {
          customerEnabled: state.customerEnabled,
          operatorPaused: state.operatorPaused,
          dispatchAllowed: state.dispatchAllowed,
          blockedReason: state.blockedReason,
          acceptance: state.acceptance
            ? { version: state.acceptance.version, username: state.acceptance.username, acceptedAt: state.acceptance.acceptedAt }
            : null,
          acceptanceCurrent: state.acceptanceCurrent,
          disclosureVersion: AI_COST_DISCLOSURE_VERSION,
          disclosureText: AI_COST_DISCLOSURE_TEXT,
          disclosureSha256: sha256(AI_COST_DISCLOSURE_TEXT),
        };
      })(),
      unclearDocuments: (() => {
        const plan = resolveUnclearDocumentPlan(repo, orgId);
        const config = loadCloudVisionConfig();
        const summary = cloudVisionMonthlySummary(repo, orgId, config, utcNow);
        return {
          policy: plan.policy,
          failureAction: plan.failureAction,
          visionOptin: plan.visionOptin,
          effectiveAction: plan.effectiveAction,
          ack: plan.ack ? { version: plan.ack.version, username: plan.ack.username, acceptedAt: plan.ack.acceptedAt } : null,
          ackCurrent: plan.ackCurrent,
          disclosureVersion: CLOUD_VISION_DATA_SHARING_VERSION,
          disclosureText: CLOUD_VISION_DATA_SHARING_TEXT,
          disclosureSha256: sha256(CLOUD_VISION_DATA_SHARING_TEXT),
          credentialConfigured: resolveCloudVisionApiKey(repo) !== null,
          poolUsed: summary.poolUsed,
          poolLimit: summary.poolLimit,
          workspaceUsed: summary.workspaceUsed,
          workspaceLimit: summary.workspaceLimit,
          paidEnabled: CLOUD_VISION_PAID_ENABLED,
        };
      })(),
    };
    res.send(aiUsagePage(c(req), data));
  });

  // Workspace AI enable/disable: home-workspace administrators only (the same
  // guard as /ai-usage). The platform operator pause is never modified here,
  // and this control never clears it — both gates must be open.
  app.post("/ai-usage/enable", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = req.staff!.organization_id;
    if (!orgId || req.staff!.demo || repo.getStaff(req.staff!.id)?.organization_id !== orgId) {
      return res.status(403).send("403 — workspace AI can be enabled only by an administrator of this workspace.");
    }
    const version = typeof req.body.disclosure_version === "string" ? req.body.disclosure_version : "";
    const digest = typeof req.body.disclosure_sha256 === "string" ? req.body.disclosure_sha256 : "";
    if (digest !== sha256(AI_COST_DISCLOSURE_TEXT)) {
      return res.redirect("/ai-usage?msg=" + encodeURIComponent("The extra-cost disclosure shown here does not match the server copy. Reload AI usage and accept the current disclosure."));
    }
    try {
      acceptWorkspaceAiCostDisclosure(repo, orgId,
        { staffId: req.staff!.id, username: req.staff!.username },
        version, req.body.accept === "1");
      res.redirect("/ai-usage?msg=" + encodeURIComponent("Workspace AI enabled after recording extra-cost acceptance. Provider calls still require an approved deployment policy and a prepaid balance."));
    } catch (error) {
      res.redirect("/ai-usage?msg=" + encodeURIComponent(error instanceof Error ? error.message : "Workspace AI could not be enabled."));
    }
  });

  app.post("/ai-usage/disable", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = req.staff!.organization_id;
    if (!orgId || req.staff!.demo || repo.getStaff(req.staff!.id)?.organization_id !== orgId) {
      return res.status(403).send("403 — workspace AI can be disabled only by an administrator of this workspace.");
    }
    try {
      disableWorkspaceAi(repo, orgId, { staffId: req.staff!.id, username: req.staff!.username });
      res.redirect("/ai-usage?msg=" + encodeURIComponent("Workspace AI disabled for this workspace. Local processing continues without AI credits."));
    } catch (error) {
      res.redirect("/ai-usage?msg=" + encodeURIComponent(error instanceof Error ? error.message : "Workspace AI could not be disabled."));
    }
  });

  // Unclear-document policy + Cloud Vision opt-in: home-workspace
  // administrators only, same guard as /ai-usage. Cloud Vision is separate
  // from generative-AI enablement above; opting in additionally requires
  // the current data-sharing acknowledgement (SHA-256 checked server-side).
  app.post("/ai-usage/unclear-policy", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = req.staff!.organization_id;
    if (!orgId || req.staff!.demo || repo.getStaff(req.staff!.id)?.organization_id !== orgId) {
      return res.status(403).send("403 — unclear-document settings can be changed only by an administrator of this workspace.");
    }
    const visionOptin = req.body.vision_optin === "1";
    if (visionOptin) {
      const digest = typeof req.body.ack_sha256 === "string" ? req.body.ack_sha256 : "";
      if (digest !== sha256(CLOUD_VISION_DATA_SHARING_TEXT)) {
        return res.redirect("/ai-usage?msg=" + encodeURIComponent("The Cloud Vision data-sharing disclosure shown here does not match the server copy. Reload AI usage and acknowledge the current disclosure."));
      }
    }
    try {
      applyUnclearDocumentSettings(repo, orgId,
        { staffId: req.staff!.id, username: req.staff!.username },
        {
          policy: String(req.body.unclear_policy ?? "") as UnclearDocumentPolicy,
          failureAction: String(req.body.failure_action ?? "") as CloudVisionFailureAction,
          visionOptin,
          ackVersion: typeof req.body.ack_version === "string" ? req.body.ack_version : "",
          ackAccepted: req.body.ack_accept === "1",
        });
      res.redirect("/ai-usage?msg=" + encodeURIComponent("Unclear-document settings saved. Cloud Vision still requires a platform credential and free allowance before it can run."));
    } catch (error) {
      res.redirect("/ai-usage?msg=" + encodeURIComponent(error instanceof Error ? error.message : "Unclear-document settings could not be saved."));
    }
  });

  const aiWorkflowPageData = (req: Request, message?: string, preview?: { version: number; result: WorkflowPreview }) => {
    const orgId = ownOrganizationId(req);
    const runtime = ctx.adapters.aiRuntime;
    const taskPolicy = runtime?.config.policy.tasks.compile_workflow;
    const disabledReason = !runtime ? "policy_not_configured"
      : !runtime.config.enabled ? runtime.config.disabledReason ?? "approval_gate_blocked"
        : !taskPolicy ? "compile_task_not_configured"
          : !runtime.providers.has(taskPolicy.provider) ? "trusted_provider_missing" : null;
    const versions = new WorkflowVersionRepository(repo.db);
    const activationService = new WorkflowActivationService(repo);
    const active = versions.activeVersion(orgId);
    const retryKey = typeof req.query.retry_key === "string" && /^workflow-draft-[a-f0-9]{32}$/i.test(req.query.retry_key)
      ? req.query.retry_key : `workflow-draft-${crypto.randomBytes(16).toString("hex")}`;
    return {
      enabled: disabledReason === null,
      disabledReason,
      activeVersion: active?.version ?? null,
      requestKey: retryKey,
      activationKey: `workflow-action-${crypto.randomBytes(16).toString("hex")}`,
      activationHistory: activationService.activations(orgId, 12),
      creditPrice: taskPolicy?.customerCredits,
      references: workflowReferencesFor(orgId),
      versions: versions.listVersions(orgId, 30),
      ...(message ? { message } : {}),
      ...(preview ? { preview } : {}),
    };
  };

  app.get("/ai-workflows", requireLogin, requireRole("admin"), (req, res) => {
    setNoStore(res);
    res.send(aiWorkflowPage(c(req), aiWorkflowPageData(req, req.query.msg ? String(req.query.msg) : undefined)));
  });

  app.post("/ai-workflows/draft", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    const requestKey = String(req.body.request_key ?? "").trim();
    const description = typeof req.body.description === "string" ? req.body.description : "";
    const back = (message: string, retry = false) => {
      const query = new URLSearchParams({ msg: message });
      if (retry) query.set("retry_key", requestKey);
      return res.redirect(`/ai-workflows?${query.toString()}`);
    };
    if (!/^workflow-draft-[a-f0-9]{32}$/i.test(requestKey)) return back("Refresh the page and submit a new workflow draft request.");
    if (!description.trim() || Buffer.byteLength(description, "utf8") > 8_000) return back("Enter a workflow description within the 8,000-byte limit.");
    const runtime = ctx.adapters.aiRuntime;
    if (!runtime) return back("AI workflow drafting is disabled because no runtime policy is configured.");
    const staff = req.staff!;
    const references = workflowReferencesFor(orgId);
    try {
      const compiled = await compileWorkflowDraft(runtime, {
        context: authorizedAiStaffContext({
          id: staff.id, organization_id: orgId, role: staff.role, active: staff.active, permissionChecked: true,
        }),
        idempotencyKey: requestKey,
        description,
        references,
      });
      const result = compiled.result;
      if (result.status === "queued") return back(`Draft request held for encrypted, retention-aware replay (queue ${result.queueId}; ${result.reasonCode}). The authorized worker will recheck current policy and credits; no plaintext input was written to the operation ledger.`, true);
      if (result.status === "uncertain") return back(`Provider outcome is uncertain (${result.reasonCode}); the operation remains held for reconciliation and will not be replayed.`);
      if (result.status === "held") return back(`Draft request held (${result.reasonCode}). Check workspace status and AI usage.`);
      if (result.status === "duplicate") return back(`This draft request was already recorded (${result.priorStatus}); no saved provider output is replayed. Refresh for a new request.`);
      if (result.status === "no_result") return back(`No usable workflow proposal was returned (${result.reasonCode}); no version was saved.`);
      const validation = compiled.validation;
      if (!validation?.ok || !validation.definition) return back("The provider proposal did not pass schema or tenant-reference checks; no workflow version was saved.");
      const version = new WorkflowVersionRepository(repo.db).saveDraft({
        organizationId: orgId, definition: validation.definition, references,
        actor: `staff:${staff.id}`, staffId: staff.id,
      });
      repo.audit(null, staff.username, "ai_workflow_draft_created", `version=${version.version}; operation=${result.operationId}; validated=1; activated=0`);
      return back(`Validated workflow saved as immutable draft version ${version.version}. It did not change live routing or send mail.`);
    } catch (error) {
      if (error instanceof WorkflowInstructionHold) {
        repo.audit(null, staff.username, "workflow_instruction_hold", `reason=${error.code}; questions=${error.questions.length}; provider_called=0; activated=0`);
        return back(`Instruction held for review (${error.code}). ${error.questions.join(" ")} No provider request was made and no rules changed.`);
      }
      return back("Workflow drafting did not complete. No workflow rules were activated; check AI usage and ask the platform owner to review policy configuration.");
    }
  });

  app.post("/ai-workflows/preview", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    setNoStore(res);
    const orgId = ownOrganizationId(req);
    const versions = new WorkflowVersionRepository(repo.db);
    const versionNumber = Number(req.body.version);
    const version = versions.getVersion(orgId, versionNumber);
    if (!version) return res.redirect(`/ai-workflows?msg=${encodeURIComponent("Workflow version not found in this workspace.")}`);
    const references = workflowReferencesFor(orgId);
    let snapshot: unknown;
    try { snapshot = JSON.parse(version.content_json); } catch { return res.redirect(`/ai-workflows?msg=${encodeURIComponent("Stored workflow snapshot could not be read.")}`); }
    const validation = validateWorkflowDefinition(snapshot, references);
    if (!validation.ok || !validation.definition) return res.redirect(`/ai-workflows?msg=${encodeURIComponent("Current tenant references no longer validate this version; review it in Configuration.")}`);
    const kind = req.body.kind === "intake" || req.body.kind === "response" ? req.body.kind : null;
    const caseTypeCode = String(req.body.case_type_code ?? "").trim() || null;
    const category = String(req.body.category ?? "").trim();
    const senderState = req.body.sender_state === "known" ? "known" : req.body.sender_state === "unknown" ? "unknown" : null;
    const docsState = ["complete", "empty", "missing", "dirty"].includes(String(req.body.docs_state))
      ? String(req.body.docs_state) as "complete" | "empty" | "missing" | "dirty" : null;
    const subject = typeof req.body.subject === "string" ? req.body.subject : "";
    const body = typeof req.body.body === "string" ? req.body.body : "";
    const docsOnFile = Number(req.body.docs_on_file);
    if (!kind || (caseTypeCode && !references.caseTypeCodes.includes(caseTypeCode)) ||
        (category && !references.categoryKeys.includes(category)) || !senderState || !docsState ||
        subject.length > 1_000 || body.length > 5_000 || !Number.isSafeInteger(docsOnFile) || docsOnFile < 0 || docsOnFile > 10_000 ||
        !["open", "parked"].includes(String(req.body.intake_signals))) {
      return res.redirect(`/ai-workflows?msg=${encodeURIComponent("Preview values are invalid or no longer match this workspace's configured references.")}`);
    }
    const result = previewWorkflow(validation.definition, {
      organizationId: orgId, kind, caseTypeCode, senderState, subject, body,
      hasAttachments: req.body.has_attachments === "1", category, bodyIsRef: req.body.body_is_ref === "1",
      intakeSignals: req.body.intake_signals as "open" | "parked", docsState, docsOnFile,
    }, version.version);
    res.send(aiWorkflowPage(c(req), aiWorkflowPageData(req, undefined, { version: version.version, result })));
  });

  // Explicit owner approval is the only path from immutable draft to live rules.
  const handleWorkflowActivation = (action: "activate" | "rollback" | "deactivate") => (req: Request, res: Response): void => {
    setNoStore(res);
    const orgId = ownOrganizationId(req);
    const requestKey = String(req.body.request_key ?? "").trim();
    const expectedRaw = String(req.body.expected_active_version ?? "").trim();
    const expected = expectedRaw === "" ? null : Number(expectedRaw);
    const version = action === "deactivate" ? undefined : Number(req.body.version);
    if (!/^workflow-action-[a-f0-9]{32}$/i.test(requestKey) || req.body.explicit_approval !== "1" ||
        !("expected_active_version" in req.body) || (expected !== null && (!Number.isSafeInteger(expected) || expected < 1)) ||
        (action !== "deactivate" && (!Number.isSafeInteger(version) || (version ?? 0) < 1))) {
      res.status(400).type("text").send("workflow_activation_invalid_approval");
      return;
    }
    const input = {
      organizationId: orgId,
      staffId: req.staff!.id,
      staffRole: req.staff!.role,
      actor: req.staff!.username,
      ...(action !== "deactivate" ? { version: version! } : {}),
      expectedActiveVersion: expected,
      idempotencyKey: requestKey,
      explicitApproval: true,
      note: String(req.body.note ?? "").replace(/[\r\n\0]/g, " ").slice(0, 300),
    };
    const service = new WorkflowActivationService(repo);
    try {
      if (action === "activate") service.activate(input);
      else if (action === "rollback") service.rollback(input);
      else service.deactivate(input);
      const message = action === "deactivate"
        ? "AI workflow deactivated. Managed live rules were removed; unsent AI drafts were held for fresh human approval. No mail was sent."
        : `Workflow version ${version} ${action === "rollback" ? "rolled back" : "activated"} transactionally. Unsent AI drafts were held; no mail was sent.`;
      res.redirect(`/ai-workflows?msg=${encodeURIComponent(message)}`);
    } catch (error) {
      if (error instanceof WorkflowActivationError) {
        const conflict = error.code.includes("conflict") || error.code === "rollback_never_activated";
        const notFound = error.code.includes("not_found") || error.code.includes("wrong_tenant_reference");
        res.status(conflict ? 409 : notFound ? 404 : 400).type("text").send(`workflow_${action}_blocked: ${error.code}`);
        return;
      }
      res.status(400).type("text").send(`workflow_${action}_blocked: activation_failed`);
    }
  };
  app.post("/ai-workflows/activate", requireLogin, requireRole("admin"), requirePermission("publish_rules"), csrfCheck, handleWorkflowActivation("activate"));
  app.post("/ai-workflows/rollback", requireLogin, requireRole("admin"), requirePermission("publish_rules"), csrfCheck, handleWorkflowActivation("rollback"));
  app.post("/ai-workflows/deactivate", requireLogin, requireRole("admin"), requirePermission("publish_rules"), csrfCheck, handleWorkflowActivation("deactivate"));

  // Configuration: requirements, replies, Gmail, intakes, templates, exports.
  // Case configuration moved to the STAFF area (round 3) — one home for
  // it; the old tab redirects so bookmarks keep working.
  app.get("/config", requireLogin, requireRole("admin"), (req, res) => {
    if (req.query.tab === "courses") return res.redirect("/staff");
    const selectedOrganizationId = req.query.organization ? Number(req.query.organization) : undefined;
    if (selectedOrganizationId !== undefined && Number.isSafeInteger(selectedOrganizationId)
      && selectedOrganizationId !== ownOrganizationId(req) && !isPlatformOperator(req.staff)) {
      return res.status(403).send("403 — this configuration belongs to another organization.");
    }
    if (req.query.tab === "requirements" && (req.staff!.organization_id ?? 1) !== 1) return res.redirect("/config?tab=case-types");
    return res.send(
      configPage(
        c(req),
        req.query.template ? String(req.query.template) : undefined,
        req.query.msg ? String(req.query.msg) : undefined,
        req.query.reqs ? String(req.query.reqs) : undefined,
        req.query.tab ? String(req.query.tab) : undefined,
        req.query.system ? String(req.query.system) : undefined,
        selectedOrganizationId,
        req.query.edit ? Number(req.query.edit) : undefined
      ));
  });

  // Generic CaseType administration. These routes are organization-scoped;
  // no academic catalogue or global settings are touched.
  // Provisioning a customer is a PLATFORM-OWNER operation: an administrator of
  // one workspace does not get to create another workspace (or decide its
  // reference prefix) because their role says `admin`.
  app.post("/config/organizations/create", requireLogin, requireRole("admin"), requirePlatformAdmin, csrfCheck, (req, res) => {
    const name = String(req.body.name ?? "").trim();
    const refPrefix = String(req.body.ref_prefix ?? "").trim().toUpperCase();
    if (!name || !/^[A-Z]{1,8}$/.test(refPrefix)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("Organization name and a 1–8 letter reference prefix are required.")}`);
    try {
      const organization = repo.createOrganization({ name, refPrefix });
      seedStarterTemplates(repo, organization.id);
      repo.audit(null, req.staff!.username, "organization_created", `${organization.name} (${organization.ref_prefix})`);
      return res.redirect(`/config?tab=case-types&organization=${organization.id}&msg=${encodeURIComponent(`Organization ${organization.name} created — an empty CaseType catalogue, with the neutral starter reply templates ready to edit.`)}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent(`Organization was not created: ${(e as Error).message}`)}`);
    }
  });

  // PPR P0-4: workflow rules — first-email and response behaviour as data.
  /**
   * A condition a hand-written JSON box will not match (wrong field name,
   * missing value, unknown field) must be refused AT SAVE time, not accepted
   * and then silently ignored at runtime. Without this, an administrator who
   * wrote `{fact: "category"}` instead of `{field: "category"}` gets a green
   * "saved and enabled" message and then wonders why the rule never fires.
   */
  const KNOWN_FIELDS = new Set(["always", "sender_state", "subject", "body", "text", "has_attachments", "category", "body_is_ref", "docs_state", "signals"]);
  const requireList = (v: unknown): string[] => {
    const raw = Array.isArray(v) ? v : typeof v === "string" || typeof v === "number" ? [v] : [];
    return raw.map((x) => String(x)).filter((x) => x !== "");
  };
  const parseRuleConditions = (body: Record<string, unknown>): RuleCondition[] => {
    const raw = String(body.conditions_json ?? "").trim();
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("conditions JSON must be an array");
      if (!parsed.length) throw new Error("a rule with no conditions would match everything — add at least one condition, or leave the box empty to clear it");
      for (let i = 0; i < parsed.length; i++) {
        const c = parsed[i] as Record<string, unknown>;
        if (!c || typeof c !== "object") throw new Error(`condition #${i + 1}: must be an object`);
        const field = c.field;
        if (typeof field !== "string" || !KNOWN_FIELDS.has(field)) {
          throw new Error(`condition #${i + 1}: unknown field “${String(field ?? "(missing)")}” — valid fields are ${[...KNOWN_FIELDS].join(", ")}`);
        }
        // Conditions that require a string list must actually have one.
        if (field === "subject" || field === "body" || field === "text" || field === "category" || field === "docs_state") {
          if (!requireList(c.values ?? c.value).length) {
            throw new Error(`condition #${i + 1}: ${field} needs at least one value`);
          }
        }
      }
      return parsed as RuleCondition[];
    }
    const out: RuleCondition[] = [];
    for (let i = 0; i < 8; i++) {
      const field = String((body as Record<string, string>)[`cond_field_${i}`] ?? "").trim();
      const value = String((body as Record<string, string>)[`cond_value_${i}`] ?? "").trim();
      // "match / does not match" — the only operator a condition row exposes.
      // Anything else stays in the raw JSON box, which is still authoritative.
      const negated = String((body as Record<string, string>)[`cond_op_${i}`] ?? "").trim() === "not";
      if (!field) continue;
      if (field === "always") out.push({ field: "always", value: true });
      else if (field === "sender_state") out.push({ field: "sender_state", value: value.toLowerCase() === "known" ? "known" : "unknown" });
      else if (field === "has_attachments") out.push({ field: "has_attachments", value: ["yes", "true", "1"].includes(value.toLowerCase()) });
      else if (field === "body_is_ref") out.push({ field: "body_is_ref", value: true });
      else if (field === "signals") out.push({ field: "signals", value: "configured_intake" });
      else if (field === "category") out.push({ field: "category", op: negated ? "not_in" : "in", values: value.split(",").map((s) => s.trim()).filter(Boolean) });
      else if (field === "docs_state") {
        const values = value.split(",").map((s) => s.trim()).filter(Boolean);
        out.push({ field: "docs_state", values: (values.length ? values : ["any"]) as never });
      } else if (field === "text" || field === "subject" || field === "body") {
        out.push({ field, op: negated ? "not_contains" : "contains_any", values: value.split(",").map((s) => s.trim()).filter(Boolean) });
      } else throw new Error(`unknown condition field '${field}'`);
    }
    return out;
  };
  const parseRuleAction = (body: Record<string, unknown>): RuleAction => {
    const b = body as Record<string, string>;
    const map = {
      green: b.map_green?.trim() || undefined,
      empty: b.map_empty?.trim() || undefined,
      missing: b.map_missing?.trim() || undefined,
    };
    const hasMap = Boolean(map.green || map.empty || map.missing);
    return {
      decision: (b.decision as RuleAction["decision"]) || undefined,
      stage: b.stage?.trim() || undefined,
      queue: b.queue?.trim() || undefined,
      priority: b.priority === "high" ? "high" : undefined,
      assign: b.assign ? Number(b.assign) : undefined,
      reply_action: (b.reply_action as RuleAction["reply_action"]) || undefined,
      template_key: b.template_key?.trim() || null,
      template_map: hasMap ? map : null,
      attachment_set: b.attachment_set?.trim() || null,
      request_info: Boolean(b.request_info),
      sla_hours: b.sla_hours ? Number(b.sla_hours) : null,
      followup: b.followup === "ladder" ? "ladder" : "none",
      followup_action: (b.followup_action as RuleAction["followup_action"]) || undefined,
      audit_code: b.audit_code?.trim() || undefined,
      fallback: b.fallback === "none" ? "none" : "human_draft",
    };
  };

  app.post("/config/workflow-rules/save", requireLogin, requirePermission("publish_rules"), csrfCheck, (req, res) => {
    try {
      const name = String(req.body.name ?? "").trim();
      const kind = String(req.body.kind) === "response" ? "response" : "intake";
      const caseTypeId = req.body.case_type_id ? Number(req.body.case_type_id) : null;
      // A rule lives in its profile's organization; legacy-scope rules live in
      // the staff member's organization.
      const orgId = (caseTypeId ? repo.caseTypeById(caseTypeId)?.organization_id : undefined) ?? req.staff!.organization_id ?? 1;
      // H-3 (rules): a hand-crafted POST cannot hang rules on another
      // tenant's profile — the acting admin only rules their own org.
      if (orgId !== (req.staff!.organization_id ?? 1)) {
        return res.redirect(`/config?tab=rules&msg=${encodeURIComponent("That CaseType belongs to another organization — rule not saved.")}`);
      }
      const conditions = parseRuleConditions(req.body);
      const action = parseRuleAction(req.body);
      // Refuse to arm a rule that names wording this organization does not
      // have: a rule pointing at a missing template silently produces no reply
      // at all, which reads to staff as "the system ignored the message".
      const wantedTemplate = typeof action.template_key === "string" ? action.template_key.trim() : "";
      if (wantedTemplate && !repo.getTemplate(wantedTemplate, orgId, caseTypeId ?? undefined)) {
        return res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`Rule was not saved: this organization has no template '${wantedTemplate}' — create it under Templates first.`)}`);
      }
      const saved = repo.saveWorkflowRule({
        id: req.body.id ? Number(req.body.id) : undefined,
        organizationId: orgId,
        caseTypeId,
        kind,
        name,
        position: req.body.position !== "" && req.body.position !== undefined ? Number(req.body.position) : undefined,
        // BUG-06: the flowchart submits the rule's current on/off state, so
        // editing a parked rule leaves it parked. The advanced form carries no
        // `enabled` field at all and keeps its historical behaviour of
        // enabling whatever it saves.
        enabled: String(req.body.enabled ?? "1") !== "0",
        conditions,
        action,
      });
      repo.audit(null, req.staff!.username, "workflow_rule_saved", `${saved.name} (#${saved.id}, ${kind})`);
      return res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`Rule “${saved.name}” saved and enabled.`)}`);
    } catch (e) {
      return res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`Rule was not saved: ${(e as Error).message}`)}`);
    }
  });

  // PPR P1-7: preview a sample email against the rule AS DRAFTED (form fields,
  // published or not) before anyone presses save. Nothing is written — the
  // response describes what would fire and who would win the order.
  app.post("/config/workflow-rules/preview", requireLogin, requirePermission("publish_rules"), csrfCheck, (req, res) => {
    try {
      const body = req.body as Record<string, string>;
      const name = String(body.name ?? "").trim() || "(unsaved rule)";
      const kind = String(body.kind) === "response" ? "response" : "intake";
      const caseTypeId = body.case_type_id ? Number(body.case_type_id) : null;
      const orgId = (caseTypeId ? repo.caseTypeById(caseTypeId)?.organization_id : undefined) ?? req.staff!.organization_id ?? 1;
      const proposed: WorkflowRule = {
        id: 0,
        organization_id: orgId,
        case_type_id: caseTypeId,
        kind,
        name,
        position: body.position !== "" && body.position !== undefined ? Number(body.position) : 9999,
        enabled: 1,
        conditions: parseRuleConditions(body),
        action: parseRuleAction(body),
      };
      // The sample message, as an applicant would send it.
      const sampleSubject = String(body.sample_subject ?? "").slice(0, 500);
      const sampleBody = String(body.sample_body ?? "").slice(0, 4000);
      const sampleFrom = String(body.sample_from ?? "").slice(0, 200);
      const docsState = (["complete", "empty", "missing", "dirty"] as const).includes(body.sample_docs_state as never)
        ? body.sample_docs_state as "complete" | "empty" | "missing" | "dirty"
        : "missing";
      const input = {
        senderState: body.sample_sender_state === "known" ? "known" as const : "unknown" as const,
        subject: sampleSubject,
        body: sampleBody,
        hasAttachments: body.sample_attachments === "1",
        category: categorizeEmail(sampleSubject, sampleBody, body.sample_attachments === "1"),
        bodyIsRef: /^[A-Z]{1,6}-\d{4}-\d{1,8}$/i.test(sampleBody.trim()),
        intakeSignals: "open" as const,
        docsState,
        docsOnFile: docsState === "empty" ? 0 : 3,
      };
      // Who else is in the running: the scope's published rules plus this one.
      const scopeRules = rulesForCaseScope(
        repo.listWorkflowRules(orgId, { kind }), caseTypeId, caseTypeId === null,
      );
      // Same comparator the pipeline uses, so "who would win" here is the same
      // answer the pipeline would give (BUG-07: it used to sort on position
      // alone and could disagree with firstMatchingRule).
      const ordered = [...scopeRules, proposed].sort(compareRuleOrder);
      const winner = firstMatchingRule(ordered, input);
      const proposedMatches = ruleMatches(proposed, input);
      const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));
      let verdict: string;
      if (winner && winner.id === 0 && proposedMatches) {
        verdict = `<b>MATCH</b> — this rule would fire for that message: ${esc(describeRule(proposed))}`;
      } else if (winner && proposedMatches) {
        verdict = `<b>MATCH, but an earlier rule wins</b> — “${esc(winner.name)}” fires first (${esc(describeRule(winner))}). Raise this rule's position to take over.`;
      } else if (winner) {
        verdict = `<b>NO MATCH</b> — this rule would not fire; “${esc(winner.name)}” would handle the message instead (${esc(describeRule(winner))}).`;
      } else {
        verdict = `<b>NO MATCH</b> — no rule in this scope would fire; the message routes to human review (nothing is ever dropped).`;
      }
      const details = `<div class="small muted" style="margin-top:6px">Sample from ${esc(sampleFrom || "(no sender)")}: category <span class="mono">${esc(input.category)}</span> · docs ${docsState} · sender ${input.senderState} · ${scopeRules.length} published rule(s) in scope.</div>`;
      res.type("html").send(`<div class="small">${verdict}</div>${details}`);
    } catch (e) {
      res.status(400).type("html").send(`<div class="small">Preview failed: ${String((e as Error).message).replace(/[&<>"]/g, "")}</div>`);
    }
  });

  app.post("/config/workflow-rules/delete", requireLogin, requirePermission("publish_rules"), csrfCheck, (req, res) => {
    repo.deleteWorkflowRule(Number(req.body.id), req.staff!.organization_id ?? 1);
    repo.audit(null, req.staff!.username, "workflow_rule_deleted", `rule #${Number(req.body.id)}`);
    res.redirect("/config?tab=rules");
  });

  app.post("/config/workflow-rules/toggle", requireLogin, requirePermission("publish_rules"), csrfCheck, (req, res) => {
    const id = Number(req.body.id);
    const rule = repo.getWorkflowRule(id);
    // H-3 (rules): toggle only the acting organization's rules — the delete
    // route is already scoped; this route must agree with it.
    if (rule && rule.organization_id !== (req.staff!.organization_id ?? 1)) return res.redirect("/config?tab=rules");
    if (rule) {
      repo.saveWorkflowRule({
        id,
        organizationId: rule.organization_id,
        caseTypeId: rule.case_type_id,
        kind: rule.kind,
        name: rule.name,
        position: rule.position,
        enabled: rule.enabled !== 1,
        conditions: rule.conditions,
        action: rule.action,
      });
      repo.audit(null, req.staff!.username, "workflow_rule_toggled", `${rule.name} (#${id}) → ${rule.enabled !== 1 ? "on" : "off"}`);
    }
    res.redirect("/config?tab=rules");
  });

  /**
   * Reorder one step inside its own chain.
   *
   * The flowchart says "first match wins", so the order has to be editable
   * from the flowchart itself — otherwise the only way to reprioritise a rule
   * is to retype a number in the advanced form and hope it is right. The
   * scope is the repository's, which is the same grouping the diagram draws.
   */
  app.post("/config/workflow-rules/move", requireLogin, requirePermission("publish_rules"), csrfCheck, (req, res) => {
    const id = Number(req.body.id);
    const dir = String(req.body.dir) === "up" ? "up" : "down";
    const rule = repo.getWorkflowRule(id);
    if (rule && rule.organization_id !== (req.staff!.organization_id ?? 1)) return res.redirect("/config?tab=rules");
    const order = rule ? repo.moveWorkflowRule(id, rule.organization_id, dir) : null;
    if (!order) {
      return res.redirect(`/config?tab=rules&msg=${encodeURIComponent(dir === "up" ? "That step is already first in its chain." : "That step is already last in its chain.")}`);
    }
    repo.audit(null, req.staff!.username, "workflow_rule_moved", `${rule!.name} (#${id}) ${dir} — chain now ${order.join(" > ")}`);
    res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`“${rule!.name}” moved ${dir}. Rules above it are tried first.`)}`);
  });

  app.post("/config/case-types/vocabulary", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const id = Number(req.body.id);
    // Tenant guard: only this administrator's own profiles are addressable —
    // a foreign id is indistinguishable from an unknown one.
    const ct = repo.listCaseTypes(ownOrganizationId(req)).find((x) => x.id === id);
    if (!ct) return res.redirect(`/config?tab=rules&msg=${encodeURIComponent("Unknown profile.")}`);
    const parseIdLabels = (text: string): Array<{ id: string; label: string; requires?: string[] }> =>
      String(text ?? "").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
        const [rawId, rawLabel, rawRequires] = line.split("|");
        const id = rawId.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
        const label = (rawLabel ?? rawId).trim();
        // P1-4: a stage line may declare required information — "stage|label|
        // item1, item2" (document keys or free-text info the file must hold).
        const requires = rawRequires ? rawRequires.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
        return requires && requires.length ? { id, label, requires } : { id, label };
      }).filter((x) => x.id);
    const b = req.body as Record<string, string>;
    repo.updateCaseTypeVocabulary(id, {
      terminology: {
        case: b.term_case?.trim() || "Case",
        contact: b.term_contact?.trim() || "Contact",
        category: b.term_category?.trim() || "Category",
        stage: b.term_stage?.trim() || "Stage",
        outcome: b.term_outcome?.trim() || "Outcome",
      },
      stages: parseIdLabels(b.stages_text ?? ""),
      queues: parseIdLabels(b.queues_text ?? ""),
    });
    repo.audit(null, req.staff!.username, "workflow_vocabulary_saved", `${ct.code}: terminology + stages + queues`);
    res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`Vocabulary, stages and queues saved for “${ct.name}”.`)}`);
  });

  app.post("/config/case-types/profile", requireLogin, requirePermission("send_automated"), csrfCheck, (req, res) => {
    const id = Number(req.body.id);
    const ct = repo.listCaseTypes(req.staff!.organization_id ?? 1).find((x) => x.id === id);
    if (!ct) return res.redirect("/config?tab=rules&msg=Unknown+profile");
    repo.updateCaseTypeProfile(id, {
      default_reply_action: String(req.body.default_reply_action) === "auto" ? "auto" : "draft",
      evidence_gate: String(req.body.evidence_gate) === "0" ? 0 : 1,
    });
    repo.audit(null, req.staff!.username, "workflow_profile_saved", `${ct.code}: default_reply_action=${String(req.body.default_reply_action)}, evidence_gate=${String(req.body.evidence_gate)}`);
    res.redirect(`/config?tab=rules&msg=${encodeURIComponent(`Profile “${ct.name}” updated.`)}`);
  });

  app.post("/config/case-types/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    // Tenant guard: configuration writes only ever reach the acting
    // administrator's own organization, whatever the form claims.
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    const code = String(req.body.code ?? "").trim();
    const name = String(req.body.name ?? "").trim();
    const category = String(req.body.category ?? "general").trim() || "general";
    if (!repo.getOrganization(organizationId) || !code || !name) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("A valid organization, CaseType code and name are required.")}`);
    const ct = repo.createCaseType(organizationId, { code, name, category, config: { rules: [] } });
    repo.audit(null, req.staff!.username, "case_type_created", `${organizationId}:${ct.code}`);
    res.redirect(`/config?tab=case-types&organization=${organizationId}#case-type-${ct.id}`);
  });

  /**
   * Rename / re-code / re-categorise a case type and retire it again.
   *
   * A case type is created once and then referenced by cases, aliases,
   * templates and workflow rules, so there was previously no way at all to
   * correct a typo in its name or code. Retiring is a soft delete: the type
   * leaves every picker and stops routing mail, but the cases that froze its
   * configuration keep their history.
   */
  app.post("/config/case-types/update", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    const ct = repo.listCaseTypes(organizationId).find((x) => x.id === caseTypeId);
    if (!ct) return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent("Unknown CaseType — nothing was saved.")}`);
    try {
      repo.updateCaseTypeIdentity(caseTypeId, {
        name: req.body.name === undefined ? undefined : String(req.body.name),
        code: req.body.code === undefined ? undefined : String(req.body.code),
        category: req.body.category === undefined ? undefined : String(req.body.category),
      });
      const saved = repo.caseTypeById(caseTypeId)!;
      repo.audit(null, req.staff!.username, "case_type_updated", `${organizationId}:${ct.code} → ${saved.code} (“${saved.name}”)`);
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Case type “${saved.name}” updated.`)}#case-type-${caseTypeId}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Case type was not updated: ${(e as Error).message}`)}#case-type-${caseTypeId}`);
    }
  });

  app.post("/config/case-types/retire", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was changed.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    const ct = repo.listCaseTypes(organizationId).find((x) => x.id === caseTypeId);
    if (!ct) return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent("Unknown CaseType — nothing was changed.")}`);
    try {
      repo.retireCaseType(caseTypeId);
      repo.audit(null, req.staff!.username, "case_type_retired", `${organizationId}:${ct.code} — stopped routing; history kept`);
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`“${ct.name}” retired. Existing cases keep their history; its addresses and rules stopped.`)}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Case type was not retired: ${(e as Error).message}`)}`);
    }
  });

  app.post("/config/case-types/reactivate", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was changed.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    try {
      const ct = repo.listRetiredCaseTypes(organizationId).find((x) => x.id === caseTypeId);
      if (!ct) return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent("Unknown retired CaseType.")}`);
      repo.reactivateCaseType(caseTypeId);
      repo.audit(null, req.staff!.username, "case_type_reactivated", `${organizationId}:${ct.code}`);
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`“${ct.name}” is active again. Re-enable its rules and addresses if you want them to run.`)}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Case type was not restored: ${(e as Error).message}`)}`);
    }
  });

  app.post("/config/case-types/document", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    // Tenant guard: configuration writes only ever reach the acting
    // administrator's own organization, whatever the form claims.
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    const ct = repo.listCaseTypes(organizationId).find((x) => x.id === caseTypeId);
    const key = String(req.body.key ?? "").trim();
    const label = String(req.body.label ?? "").trim();
    if (!ct || !key || !label) return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent("Unknown CaseType or incomplete document slot.")}`);
    // An axis makes the slot conditional: it applies only for the values of
    // that axis listed here. Blank axis (the default) means "always applies".
    const axis = String(req.body.axis ?? "").trim();
    const axisValues = String(req.body.axis_values ?? "")
      .split(",").map((v) => v.trim()).filter(Boolean);
    // Silently ignoring an unknown axis would leave a slot that looks
    // conditional and never is. Reject it instead, naming the axes that exist.
    if (axis && !repo.listOrganizationDocumentAxes(organizationId).some((ax) => ax.key === axis)) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Document slot was not saved: “${axis}” is not one of this organization's axes.`)}#case-type-${caseTypeId}`);
    }
    try {
      repo.upsertDocumentDefinition(caseTypeId, {
        key, label,
        required: String(req.body.required) !== "0",
        blocking: String(req.body.blocking) !== "0",
        position: Number(req.body.position ?? 0) || 0,
        axis: axis || null,
        values: axis ? axisValues : null,
      });
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Document slot was not saved: ${(e as Error).message}`)}#case-type-${caseTypeId}`);
    }
    repo.audit(null, req.staff!.username, "case_type_document_saved", `${ct.code}:${key}${axis ? ` (axis ${axis} = ${axisValues.join("/") || "any"})` : ""}`);
    res.redirect(`/config?tab=case-types&organization=${organizationId}#case-type-${caseTypeId}`);
  });

  app.post("/config/case-types/document-delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    // Tenant guard: configuration writes only ever reach the acting
    // administrator's own organization, whatever the form claims.
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    const ct = repo.listCaseTypes(organizationId).find((x) => x.id === caseTypeId);
    if (ct) repo.deleteDocumentDefinition(caseTypeId, String(req.body.key ?? ""));
    res.redirect(`/config?tab=case-types&organization=${organizationId}#case-type-${caseTypeId}`);
  });

  app.post("/config/case-types/rules", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    // Tenant guard: configuration writes only ever reach the acting
    // administrator's own organization, whatever the form claims.
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    const caseTypeId = Number(req.body.case_type_id);
    const ct = repo.listCaseTypes(organizationId).find((x) => x.id === caseTypeId);
    if (!ct) return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent("Unknown CaseType — no rules saved.")}`);
    try {
      const parsed: unknown = JSON.parse(String(req.body.rules_json ?? "[]"));
      validateRuleTree(parsed);
      repo.updateCaseTypeRules(caseTypeId, parsed);
      repo.audit(null, req.staff!.username, "case_type_rules_saved", `${ct.code}: ${parsed.length} top-level nodes`);
      return res.redirect(`/config?tab=case-types&organization=${organizationId}#case-type-${caseTypeId}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Rule tree was not saved: ${(e as Error).message}`)}#case-type-${caseTypeId}`);
    }
  });

  app.post("/config/case-types/axes", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const organizationId = Number(req.body.organization_id);
    // Tenant guard: configuration writes only ever reach the acting
    // administrator's own organization, whatever the form claims.
    if (organizationId !== ownOrganizationId(req)) return res.redirect(`/config?tab=case-types&msg=${encodeURIComponent("That configuration belongs to another organization — nothing was saved.")}`);
    if (!repo.getOrganization(organizationId)) return res.redirect("/config?tab=case-types&msg=Unknown+organization");
    try {
      const parsed: unknown = JSON.parse(String(req.body.axes_json ?? "[]"));
      if (!Array.isArray(parsed) || parsed.length > 50 || parsed.some((x: any) => !x || typeof x.key !== "string" || typeof x.label !== "string" || !Array.isArray(x.values))) throw new Error("axes must be [{key,label,values:[]}]");
      repo.replaceOrganizationDocumentAxes(organizationId, parsed as Array<{ key: string; label: string; values: string[] }>);
      repo.audit(null, req.staff!.username, "organization_axes_saved", `${organizationId}: ${parsed.length} axes`);
      return res.redirect(`/config?tab=case-types&organization=${organizationId}`);
    } catch (e) {
      return res.redirect(`/config?tab=case-types&organization=${organizationId}&msg=${encodeURIComponent(`Axes were not saved: ${(e as Error).message}`)}`);
    }
  });

  // PPR P0-5: attachment sets — organization-owned groups of sendable files.
  app.post("/config/attachment-sets/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const name = String(req.body.name ?? "").trim();
    // H-3 consistency: the Document-library tab is own-org only (no picker,
    // uploads are org-checked) — sets are always created in the ACTING
    // admin's organization, whatever a hand-crafted form claims.
    const orgId = organizationId(req);
    if (!name) return res.redirect(`/config?tab=pack&msg=${encodeURIComponent("A set needs a name.")}`);
    try {
      const set = repo.createAttachmentSet(orgId, name, String(req.body.description ?? ""));
      repo.audit(null, req.staff!.username, "attachment_set_created", `${set.name} (#${set.id}, org ${orgId})`);
      res.redirect(`/config?tab=pack&msg=${encodeURIComponent(`Set “${set.name}” created — upload its PDFs below.`)}#aset-${set.id}`);
    } catch (e) {
      res.redirect(`/config?tab=pack&msg=${encodeURIComponent(`Set was not created: ${(e as Error).message}`)}`);
    }
  });

  app.post("/config/attachment-sets/upload",
    requireLogin, requireRole("admin"), csrfCheck,
    express.raw({ type: "application/pdf", limit: "12mb" }),
    (req, res) => {
      const set = repo.getAttachmentSet(Number(req.query.set));
      // H-3 (pack channel): the set must belong to the ACTING admin's
      // organization — a foreign set id is indistinguishable from an unknown
      // one, so nobody can drop files into another tenant's outgoing mail.
      if (!set || set.organization_id !== organizationId(req)) return res.status(400).send("Unknown attachment set.");
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 512 || body.subarray(0, 5).toString() !== "%PDF-") {
        return res.status(400).send("Not a PDF.");
      }
      // The filename arrives as a query parameter (raw-body upload).
      const rawName = String(req.query.filename ?? "").trim();
      const filename = rawName.replace(/[/\\]/g, "_").slice(0, 120) || `document-${Date.now()}.pdf`;
      repo.addAttachmentSetFile(set.id, { filename, mime: "application/pdf", content: body, provenance: "uploaded" });
      repo.audit(null, req.staff!.username, "attachment_set_file_added", `${set.name}: ${filename} (${body.length} bytes)`);
      res.send("Uploaded.");
    });

  app.post("/config/attachment-sets/file-delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const fileId = Number(req.body.file_id);
    const rows = repo.listAttachmentSets(organizationId(req));
    for (const s of rows) {
      if (repo.listAttachmentSetFiles(s.id).some((f) => f.id === fileId)) {
        repo.deleteAttachmentSetFile(fileId);
        repo.audit(null, req.staff!.username, "attachment_set_file_removed", `${s.name}: file #${fileId}`);
        return res.redirect(`/config?tab=pack#aset-${s.id}`);
      }
    }
    res.redirect(`/config?tab=pack&msg=${encodeURIComponent("Unknown file.")}`);
  });

  app.post("/config/attachment-sets/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const set = repo.getAttachmentSet(Number(req.body.set_id));
    if (set && set.organization_id === organizationId(req)) {
      repo.deleteAttachmentSet(set.id, organizationId(req));
      repo.audit(null, req.staff!.username, "attachment_set_deleted", `${set.name} (#${set.id})`);
    }
    res.redirect(`/config?tab=pack&msg=${encodeURIComponent(`Set “${set?.name ?? "?"}” deleted. Templates referencing it will attach nothing (and say so in the audit).`)}`);
  });

  // Official pack files: download (staff) + replace (raw PDF upload).
  app.get("/pack/:key", requireLogin, (req, res) => {
    const slot = repo.listOrganizationPackSlots(organizationId(req)).find((candidate) => candidate.key === req.params.key);
    if (!slot?.content || !slot.filename) return res.status(404).send("Organization file not found");
    res.setHeader("Content-Type", slot.mime ?? "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${slot.filename.replace(/[\r\n"\\]/g, "_")}"`);
    res.send(slot.content);
  });

  // ── This organization's mailbox connection ────────────────────────────────
  // Every route below acts on the SIGNED-IN ADMINISTRATOR'S OWN organization
  // and no other. There is no organization parameter to tamper with: the tenant
  // comes from the session, so customer B cannot address customer A's
  // connection even by guessing an id.

  app.post("/settings/gmail/credentials", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    try {
      transitionMailboxConnection(repo, orgId, "manual_save", {
        actor: req.staff!.username,
        address: String(req.body.gmail_address ?? ""),
        clientId: String(req.body.gmail_client_id ?? ""),
        clientSecret: String(req.body.gmail_client_secret ?? "").trim() || undefined,
        refreshToken: String(req.body.gmail_refresh_token_manual ?? "").trim() || undefined,
        publicBaseUrl: String(req.body.gmail_public_base_url ?? ""),
      });
    } catch (error) {
      if (error instanceof MailConnectionOwnershipError) {
        repo.audit(null, req.staff!.username, "gmail_connect_rejected_cross_tenant", `organization ${orgId}: attempted to reuse an address or grant already bound elsewhere`);
        return res.redirect(settingsBack("These Gmail credentials are already assigned to another organization and were not saved."));
      }
      return res.redirect(settingsBack(`Gmail credentials were not saved: ${(error as Error).message}`));
    }
    res.redirect(settingsBack("Credentials saved for this organization, but are not counted or used until Google verifies the mailbox and required access. Press “Connect with Google”."));
  });

  app.get("/settings/gmail/connect", (req, res, next) => {
    if (!hasDesktopStartMarker(req.query)) { next(); return; }
    const binding = parseDesktopStartQuery(req.query, "mailbox");
    const origin = binding ? desktopOriginForRequest(req) : null;
    const returnPath = binding ? desktopMailboxStartPath(binding) : null;
    if (!binding || !origin || !returnPath || !binding.ticket) {
      refuseDesktopStart(res, settingsBack("This desktop mailbox link is invalid. Start again from the desktop app."));
      return;
    }
    if (!req.staff) {
      setNoStore(res);
      res.redirect(`/login?next=${encodeURIComponent(returnPath)}`);
      return;
    }
    const consumed = repo.consumeDesktopFlowTicket({
      ticket: binding.ticket,
      purpose: "mailbox",
      state: binding.state,
      challenge: binding.challenge,
      origin,
      staffId: req.staff.id,
      organizationId: ownOrganizationId(req),
    });
    if (!consumed) {
      refuseDesktopStart(res, settingsBack("This browser is not signed in as the administrator who started the desktop mailbox flow. Return to the desktop app and start again."));
      return;
    }
    next();
  }, requireLogin, requireRole("admin"), (req, res) => {
    const orgId = ownOrganizationId(req);
    const markedDesktop = hasDesktopStartMarker(req.query);
    const desktopBinding = markedDesktop ? parseDesktopStartQuery(req.query, "mailbox") : null;
    const desktopOrigin = desktopBinding ? desktopOriginForRequest(req) : null;
    if (markedDesktop && (!desktopBinding || !desktopOrigin)) {
      refuseDesktopStart(res, settingsBack("This desktop mailbox link is invalid. Start again from the desktop app."));
      return;
    }
    const connection = repo.getMailConnection(orgId);
    const mailboxAddress = connection?.address.trim() ?? "";
    if (mailboxAddress) {
      try {
        assertMailboxConnectionCapacity(repo.db, orgId, mailboxAddress);
      } catch (error) {
        if (error instanceof PlanLimitExceededError) {
          return res.redirect(settingsBack("Mailbox allowance reached. Disconnect another mailbox before connecting this one."));
        }
        return res.redirect(settingsBack("Set a valid mailbox address before connecting this organization."));
      }
    }
    const envCid = (process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_OAUTH_CLIENT_ID?.trim() || "");
    // The OAuth client belongs to THIS organization unless the installation
    // supplies one client for everyone. Another tenant's client id is never
    // used to authorize this mailbox.
    const clientId = connection?.client_id.trim() || envCid;
    if (!clientId) return res.redirect(settingsBack("Save this organization's OAuth client ID first, or set GOOGLE_CLIENT_ID in the environment for one-click connect."));
    const state = desktopBinding?.state ?? crypto.randomBytes(32).toString("hex");
    const browserToken = oauthBrowserToken(req, res);
    // The state is bound to this session, this administrator, this ORGANIZATION
    // and this purpose, and it expires in ten minutes. A state string that
    // leaks (a screenshot, a shared URL) cannot be spent by anyone else.
    repo.createOAuthTransaction({
      state,
      browserToken,
      purpose: "gmail_connect",
      staffId: req.staff!.id,
      organizationId: orgId,
      sessionToken: req.sessionId ?? null,
      desktopReturn: desktopBinding !== null,
      desktopChallenge: desktopBinding?.challenge,
      desktopOrigin: desktopOrigin ?? undefined,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    const redirectUri = gmailRedirectUri(repo, req.protocol, req.get("host") ?? "localhost");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    // The narrowest scope set that covers every call this product makes.
    url.searchParams.set(
      "scope",
      "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send"
    );
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    res.redirect(url.toString());
  });

  app.get("/settings/gmail/callback", requireLogin, requireRole("admin"), async (req, res) => {
    const orgId = ownOrganizationId(req);
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const browserToken = parseCookies(req.headers.cookie)[OAUTH_BROWSER_COOKIE] ?? "";
    const transaction = repo.consumeOAuthTransaction({
      state, browserToken, staffId: req.staff!.id,
      organizationId: orgId, sessionToken: req.sessionId ?? null,
    });
    if (!transaction || transaction.purpose !== "gmail_connect" || transaction.staffId !== req.staff!.id || transaction.organizationId !== orgId) {
      repo.audit(null, req.staff!.username, "gmail_connect_state_refused",
        `organization ${orgId}: OAuth state did not match this browser, session and organization`);
      return res.redirect(settingsBack("OAuth state could not be verified for this browser, administrator session and organization. Start connecting again."));
    }
    const desktopChallenge = transaction.desktopChallenge ?? "";
    const desktopOrigin = transaction.desktopOrigin ?? "";
    if (transaction.desktopReturn && (!isDesktopState(state) || !isDesktopChallenge(desktopChallenge)
      || !desktopOrigin || desktopOriginForRequest(req) !== desktopOrigin)) {
      repo.audit(null, req.staff!.username, "desktop_oauth_callback_refused", `organization ${orgId}: reason=invalid_binding`);
      return res.redirect(settingsBack("This desktop mailbox return is invalid. Start again from the desktop app."));
    }
    if (req.query.error) {
      const err = String(req.query.error);
      const desc = req.query.error_description ? ` — ${String(req.query.error_description)}` : "";
      const hint = err === "redirect_uri_mismatch"
        ? " The redirect URI must match the Google console byte-for-byte (scheme, host, port and http/https)."
        : err === "access_denied" ? " While consent is in testing, only listed test users can approve access." : "";
      return res.redirect(settingsBack(`Google returned an authorization error: ${err}${desc}.${hint}`));
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!code || code.length > 2048) return res.redirect(settingsBack("Google did not return a valid authorization code."));
    const envCid = process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_OAUTH_CLIENT_ID?.trim() || "";
    const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || "";
    const current = repo.getMailConnection(orgId);
    const clientId = current?.client_id.trim() || envCid;
    const clientSecret = current?.client_secret.trim() || envSecret;
    if (!clientId || !clientSecret) return res.redirect(settingsBack("The OAuth client is incomplete. Add its client ID and secret, then connect again."));
    const redirectUri = gmailRedirectUri(repo, req.protocol, req.get("host") ?? "localhost");
    const requiredScopes = [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
    ];
    try {
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const token = await tokenResponse.json() as { refresh_token?: string; access_token?: string; expires_in?: number };
      if (!tokenResponse.ok || !token.refresh_token || !token.access_token) {
        return res.redirect(settingsBack("Google did not provide a complete refreshable grant. Try connecting again and approve access."));
      }

      // Ask Google's tokeninfo endpoint for the actual granted scope set. Do not
      // infer grants from the request URL or the administrator-typed address.
      const infoResponse = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token.access_token)}`, {
        method: "GET", signal: AbortSignal.timeout(10_000),
      });
      if (!infoResponse.ok) {
        repo.audit(null, req.staff!.username, "gmail_connect_tokeninfo_unavailable",
          `organization ${orgId}: Google permission verification returned HTTP ${infoResponse.status}; no grant was saved`);
        return res.redirect(settingsBack("Google could not verify the Gmail permissions just now. No credentials were saved; try connecting again shortly."));
      }
      const tokenInfo = await infoResponse.json() as { scope?: string };
      const grantedScopes = typeof tokenInfo.scope === "string" ? [...new Set(tokenInfo.scope.trim().split(/\s+/).filter(Boolean))].sort() : [];
      const scopeIdentifiersUnexpected = grantedScopes.some((scope) =>
        (/gmail\.(readonly|send)$/i.test(scope) || /\/auth\/gmail\./i.test(scope)) && !requiredScopes.includes(scope));
      if (scopeIdentifiersUnexpected) {
        repo.audit(null, req.staff!.username, "gmail_connect_scope_strings_unexpected", `organization ${orgId}: Google permission identifiers differed from the expected values; connection stopped for owner review`);
        return res.redirect(settingsBack("Google returned an unexpected Gmail permission identifier. Nothing was saved; an owner must review the permission mapping before retrying."));
      }
      if (requiredScopes.some((scope) => !grantedScopes.includes(scope))) {
        repo.audit(null, req.staff!.username, "gmail_connect_rejected_scope", `organization ${orgId}: Google did not grant the required Gmail read and send access`);
        return res.redirect(settingsBack("Google did not grant both required permissions to read and send Gmail. No mailbox credentials were saved; reconnect and approve both permissions."));
      }

      const profile = deps.gmailProfileVerifier
        ? await deps.gmailProfileVerifier({ address: current?.address ?? "", clientId, clientSecret, refreshToken: token.refresh_token, accessToken: token.access_token })
        : await new GmailClient({
          address: current?.address ?? "", clientId, clientSecret, refreshToken: token.refresh_token,
          accessToken: token.access_token,
          accessTokenExpiry: Date.now() + Math.max(60, Number(token.expires_in ?? 3600)) * 1000,
        }).getProfile();
      const verifiedAddress = String(profile.emailAddress ?? "").trim().toLowerCase();
      if (!verifiedAddress || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(verifiedAddress)) {
        repo.audit(null, req.staff!.username, "gmail_connect_rejected_profile", `organization ${orgId}: Gmail returned no usable profile address`);
        return res.redirect(settingsBack("Google could not verify the mailbox address. No credentials were saved; reconnect with the mailbox you intend to use."));
      }
      const event = !current ? "connect" : current.address.trim().toLowerCase() === verifiedAddress ? "reconnect" : "replace_address";
      assertMailboxConnectionCapacity(repo.db, orgId, verifiedAddress);
      const saveVerifiedConnection = () => transitionMailboxConnection(repo, orgId, event, {
        actor: req.staff!.username,
        address: verifiedAddress,
        clientId,
        clientSecret,
        refreshToken: token.refresh_token,
        publicBaseUrl: current?.public_base_url,
        grantedScopes: grantedScopes.join(" "),
        verifiedAt: new Date().toISOString(),
      });
      if (transaction.desktopReturn) {
        if (!req.sessionId) throw new Error("Desktop mailbox return requires its browser session");
        // Provider calls happen before this lock. Recheck both the original
        // desktop session and this browser session, then save + issue atomically.
        const outcome = repo.db.transaction(() => {
          if (!repo.desktopMailboxFlowActive({
            state,
            origin: desktopOrigin,
            staffId: req.staff!.id,
            organizationId: orgId,
            browserSession: req.sessionId!,
          })) return null;
          const saved = saveVerifiedConnection();
          if (!saved) throw new Error("Verified mailbox connection was not saved");
          repo.audit(null, req.staff!.username, "gmail_profile_verified", `organization ${orgId}: Gmail profile and required scopes verified`);
          return desktopReturnLocation("mailbox", req.staff!.id, req.sessionId!, state, desktopChallenge, desktopOrigin, orgId);
        }).immediate() as string | null;
        if (!outcome) {
          repo.audit(null, req.staff!.username, "desktop_oauth_callback_refused", `organization ${orgId}: reason=session_binding`);
          return res.redirect(settingsBack("The desktop or browser session changed during mailbox authorization. Nothing was saved; return to the desktop app and start again."));
        }
        setNoStore(res);
        return res.redirect(outcome);
      }
      const saved = saveVerifiedConnection();
      repo.audit(null, req.staff!.username, "gmail_profile_verified", `organization ${orgId}: Gmail profile and required scopes verified`);
      return res.redirect(settingsBack(`Gmail verified for ${saved?.address ?? verifiedAddress}. Required read and send access is confirmed.`));
    } catch (error) {
      if (error instanceof MailConnectionOwnershipError) {
        repo.audit(null, req.staff!.username, "gmail_connect_rejected_cross_tenant", `organization ${orgId}: verified address or grant is already bound elsewhere`);
        return res.redirect(settingsBack("That Gmail address or authorization is already connected to another organization. Nothing was saved."));
      }
      if (error instanceof PlanLimitExceededError) {
        return res.redirect(settingsBack("Mailbox allowance reached. Disconnect another mailbox before connecting this one."));
      }
      // Preserve a safe, non-secret audit trail without serializing provider
      // request objects, which can contain credentials.
      const classified = classifyGmailError(error);
      repo.audit(null, req.staff!.username, "gmail_connect_failed", `organization ${orgId}: ${classified.code}`);
      log(`gmail_connect_verification_failed organizationId=${orgId} outcome=${classified.outcome}`, "error");
      return res.redirect(settingsBack("Google could not verify this Gmail connection. Check the OAuth setup and required permissions, then try again."));
    }
  });

  // OR-4: one real, lightweight call against THIS ORGANIZATION's mailbox —
  // success or a helpful plain-words error, never silence.
  app.post("/settings/gmail/test", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    const connection = repo.getMailConnection(orgId);
    const mailboxAddress = connection?.address.trim() ?? "";
    if (mailboxAddress) {
      try { assertMailboxConnectionCapacity(repo.db, orgId, mailboxAddress); }
      catch (error) {
        if (error instanceof PlanLimitExceededError) return res.redirect(settingsBack("Mailbox allowance reached. Disconnect another mailbox before testing this connection."));
        return res.redirect(settingsBack("Set a valid mailbox address before testing this connection."));
      }
    }
    if (!connection || connection.lifecycle_state !== "connected") {
      return res.redirect(settingsBack(connection?.lifecycle_state === "needs_reconnect"
        ? "Not connected: Google authorization needs reconnecting. This mailbox no longer holds a counted slot."
        : "Not connected: complete Google verification first; manual credentials alone do not verify mailbox identity or permissions."));
    }
    if (!deps.organizationConnectionTest) {
      return res.redirect(settingsBack("Connection testing is unavailable — this server was started without live mail sync."));
    }
    const result = await deps.organizationConnectionTest(orgId);
    const currentAfterTest = repo.getMailConnection(orgId);
    const staleTestMessage = "This mailbox connection changed while its test was running; the result was ignored. Test the current connection again.";
    if (!currentAfterTest || currentAfterTest.generation !== connection.generation) {
      repo.audit(null, req.staff!.username, "gmail_test_stale_result",
        `organization ${orgId}: test result for generation ${connection.generation} ignored; current generation ${currentAfterTest?.generation ?? "missing"}`);
      return res.redirect(settingsBack(staleTestMessage));
    }
    if (!result.ok) {
      const classified = classifyGmailError(result.error);
      const message = classified.outcome === "revoked_token"
        ? "Google authorization is no longer valid; reconnect required."
        : result.error?.message ?? "Connection could not be verified.";
      const recorded = repo.recordMailSync(orgId, connection.generation, { at: new Date().toISOString(), error: message.slice(0, 300) });
      if (!recorded) {
        repo.audit(null, req.staff!.username, "gmail_test_stale_result", `organization ${orgId}: stale test failure for generation ${connection.generation} ignored`);
        return res.redirect(settingsBack(staleTestMessage));
      }
      if (classified.outcome === "revoked_token") {
        const revoked = transitionMailboxConnection(repo, orgId, "revoke_confirmed", {
          actor: req.staff!.username, reason: classified.code, expectedGeneration: connection.generation,
        });
        if (!revoked || revoked.lifecycle_state !== "needs_reconnect" || revoked.lifecycle_reason !== "invalid_grant_confirmed") {
          repo.audit(null, req.staff!.username, "gmail_test_stale_result", `organization ${orgId}: revoke result for generation ${connection.generation} was superseded`);
          return res.redirect(settingsBack(staleTestMessage));
        }
      } else {
        repo.audit(null, req.staff!.username, "gmail_test_failed", `organization ${orgId}: ${classified.code}`);
      }
      return res.redirect(settingsBack(classified.outcome === "revoked_token"
        ? "Not connected: Google authorization was revoked or expired. Reconnect this mailbox to restore service; its mailbox slot has been released."
        : `Gmail test connection failed for this organization: ${message}`));
    }
    if (!repo.recordMailSync(orgId, connection.generation, { at: new Date().toISOString(), clearError: true })) {
      repo.audit(null, req.staff!.username, "gmail_test_stale_result", `organization ${orgId}: stale test success for generation ${connection.generation} ignored`);
      return res.redirect(settingsBack(staleTestMessage));
    }
    repo.audit(null, req.staff!.username, "gmail_tested", `organization ${orgId}: test connection succeeded`);
    return res.redirect(settingsBack(
      result.messageCount
        ? "Gmail test connection succeeded — this organization's mailbox is reachable, recent mail found."
        : "Gmail test connection succeeded — this organization's mailbox is reachable (no mail in the last day, which is fine)."
    ));
  });

  // R-47-1: a saved-but-unverified mailbox (manual save or GMAIL_* environment
  // adoption) only becomes `connected` through the FULL provider check —
  // refresh, tokeninfo scopes (with the callback's unexpected-identifier stop
  // rule) and the profile address — never through an operator attestation or a
  // bare connectivity test. Same permission surface as the test route above.
  app.post("/settings/gmail/verify", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    const connection = repo.getMailConnection(orgId);
    if (!connection) {
      return res.redirect(settingsBack("There is no mailbox connection for this organization yet — save the mailbox address and credentials first."));
    }
    if (connection.lifecycle_state === "connected") {
      return res.redirect(settingsBack("This mailbox is already verified by Google — no further verification is needed."));
    }
    if (connection.lifecycle_state === "needs_reconnect") {
      return res.redirect(settingsBack("Not connected: Google authorization needs reconnecting. Press “Connect with Google…” to restore this mailbox."));
    }
    if (connection.lifecycle_state !== "needs_verification") {
      return res.redirect(settingsBack("This mailbox connection was disconnected — save the mailbox credentials again before verifying."));
    }
    if (deps.gmailConfigured === false) {
      return res.redirect(settingsBack("Mock mode: mailbox verification is disabled. Set MODE=live to verify with Google."));
    }
    if (!deps.organizationConnectionVerify) {
      return res.redirect(settingsBack("Verification is unavailable — this server was started without live mail sync."));
    }
    try {
      const result = await deps.organizationConnectionVerify(orgId, req.staff!.username);
      return res.redirect(settingsBack(result.message));
    } catch (error) {
      // Never surface a raw provider/transaction failure: plain words, audited.
      const classified = classifyGmailError(error);
      repo.audit(null, req.staff!.username, "gmail_verify_failed", `organization ${orgId}: ${classified.code}`);
      return res.redirect(settingsBack("Google could not verify this mailbox just now; nothing was changed. Try again shortly."));
    }
  });

  app.post("/settings/gmail/disconnect", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    const prior = repo.getMailConnection(orgId);
    const refreshToken = prior?.refresh_token.trim() ?? "";
    let remoteRevocationFailed = false;
    if (refreshToken) {
      try {
        const revoked = await fetch("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refreshToken }).toString(),
          signal: AbortSignal.timeout(8_000),
        });
        if (!revoked.ok) throw new Error("remote_revoke_rejected");
      } catch {
        remoteRevocationFailed = true;
        // Remote revocation is best-effort; the local tenant disconnect always
        // completes, and the audit intentionally contains no token/provider body.
        repo.audit(null, req.staff!.username, "gmail_remote_revoke_failed", `organization ${orgId}: provider revoke failed; local disconnect completed`);
      }
    }
    transitionMailboxConnection(repo, orgId, "disconnect", { actor: req.staff!.username });
    const message = remoteRevocationFailed
      ? "Gmail disconnected for this organization — local credentials were removed and its mailbox slot was released. Google did not confirm revocation; if concerned, revoke ARS app access in your Google Account settings."
      : "Gmail disconnected for this organization — local credentials were removed and its mailbox slot was released.";
    res.redirect(settingsBack(message));
  });

  // Manual "Sync now": poll THIS ORGANIZATION's mailbox immediately instead of
  // waiting for the next 60s pass. Other organizations keep their own schedule.
  app.post("/settings/gmail/sync", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    if (!deps.organizationSync) {
      return res.redirect(settingsBack("No live mailbox — this server was started without mailbox sync."));
    }
    const connection = repo.getMailConnection(orgId);
    if (connection?.lifecycle_state !== "connected") {
      return res.redirect(settingsBack(connection?.lifecycle_state === "needs_reconnect"
        ? "Google authorization needs reconnecting before syncing this mailbox. Reconnect to restore service; its mailbox slot has been released."
        : "Google verification is required before syncing this mailbox."));
    }
    const pass = await deps.organizationSync(orgId);
    if (!pass.ran) {
      return res.redirect(settingsBack("A sync for this organization is already running — give it a few seconds, then try again."));
    }
    if (pass.outcome) return res.redirect(settingsBack(pass.outcome));
    const err = pass.result;
    if (err) {
      repo.audit(null, req.staff!.username, "gmail_sync_failed", `organization ${orgId}: ${err.message.slice(0, 200)}`);
      return res.redirect(settingsBack(`Sync failed for this organization: ${err.message}`));
    }
    repo.audit(null, req.staff!.username, "gmail_synced", `organization ${orgId}: manual sync from Settings`);
    res.redirect(settingsBack("This organization's inbox synced — new mail has been triaged."));
  });
  // Round 11: one-off backfill — pull THIS organization's older mail.
  app.post("/settings/gmail/backfill", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    const orgId = ownOrganizationId(req);
    const { BACKFILL_WINDOWS } = await import("../ingestion/sync");
    const days = Number(req.body.days);
    if (!BACKFILL_WINDOWS.includes(days)) {
      return res.redirect(`/settings?msg=${encodeURIComponent("Backfill windows are 30, 90 or 365 days.")}#connections`);
    }
    if (!deps.organizationBackfill) {
      return res.redirect(`/settings?msg=${encodeURIComponent("Backfill is unavailable — the server was started without live mailbox sync.")}#connections`);
    }
    const connection = repo.getMailConnection(orgId);
    if (connection?.lifecycle_state !== "connected") {
      const message = connection?.lifecycle_state === "needs_reconnect"
        ? "Google authorization needs reconnecting before backfilling this mailbox. Reconnect to restore service; its mailbox slot has been released."
        : "Google verification is required before backfilling this mailbox.";
      return res.redirect(`/settings?msg=${encodeURIComponent(message)}#connections`);
    }
    const pass = await deps.organizationBackfill(orgId, days);
    if (!pass.ran) {
      return res.redirect(`/settings?msg=${encodeURIComponent("A sync or backfill for this organization is already running — wait for it to finish, then try again.")}#connections`);
    }
    if (pass.result) {
      return res.redirect(`/settings?msg=${encodeURIComponent(`Backfill failed for this organization: ${pass.result.message}`)}#connections`);
    }
    repo.audit(null, req.staff!.username, "gmail_backfill", `organization ${orgId}: pulled mail from the last ${days} days from this organization's own mailbox`);
    res.redirect(`/settings?msg=${encodeURIComponent(`History pulled — this organization's mail from the last ${days} days is now in All Mail.`)}#connections`);
  });

  // ── Gemini credential storage (no probe calls outside the AI gateway) ───
  // Saving a provider key is not an authorization or an AI request. The
  // owner-approved gateway policy alone can permit metered provider work.
  /** Gemini's secret is managed only in the installation secret store;
   *  the approved task policy supplies the model and environment variables
   *  never supply or replace the key. */
  const geminiCredentials = (): { apiKey: string } | null => resolveGeminiCredentials(repo);
  const rebuildAdapters = () => {
    try {
      // Credential storage alone never enables a provider call. buildAdapters
      // requires the separately owner-approved, bounded runtime policy and
      // routes all optional model work through AiGateway.
      ctx.adapters = buildAdapters(loadConfig(), ctx.adapters.sender, repo);
      repo.setSetting("gemini_last_error", "");
    } catch (e) {
      repo.setSetting("gemini_last_error", (e as Error).message.slice(0, 300));
    }
  };
  // Boot with a key that was saved earlier (server restarts keep it working).
  rebuildAdapters();

  // The AI provider key is INSTALLATION-wide (one key powers optional document
  // vision and classification for every tenant). That makes it a
  // platform-owner credential: a customer administrator must not rewrite it, or
  // believe their subscription bought it.
  app.post("/settings/gemini", requireLogin, requireRole("admin"), requirePlatformAdmin, csrfCheck, (req, res) => {
    const back = (m: string) => `/settings?msg=${encodeURIComponent(m)}#connections`;
    // Installation-scoped secret: resolved through the one platform-secret
    // owner rule, and only a platform admin may write it.
    const key = String(req.body.gemini_api_key ?? "").trim();
    if (req.body.clear !== undefined) {
      repo.deletePlatformSecret("gemini_api_key");
      repo.setSetting("gemini_last_error", "");
      rebuildAdapters();
      repo.audit(null, req.staff!.username, "gemini_disabled", "API key removed — back to text/OCR reading");
      return res.redirect(back("Gemini key removed. Document reading falls back to text/OCR only."));
    }
    if (!key && !repo.hasPlatformSecret("gemini_api_key")) {
      return res.redirect(back("Paste a Gemini API key first (get one from your provider account)."));
    }
    if (key) {
      try {
        repo.setPlatformSecret("gemini_api_key", key);
      } catch (error) {
        return res.redirect(back(`Credential not saved: ${(error as Error).message}`));
      }
    }
    rebuildAdapters();
    repo.audit(null, req.staff!.username, "gemini_credential_saved", "installation Gemini credential saved; no provider request was made");
    return res.redirect(back("Gemini credential saved; no provider call was made. Task models and provider work require the separate approved runtime policy."));
  });

  app.post("/settings/organization", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const name = String(req.body.organization_name ?? "").trim();
    const primary = String(req.body.primary_color ?? "").trim();
    const accent = String(req.body.accent_color ?? "").trim();
    const refPrefix = String(req.body.ref_prefix ?? "").trim().toUpperCase();
    const validColor = (value: string) => /^#[0-9a-f]{6}$/i.test(value);
    if (!name) return res.redirect(`/settings?msg=${encodeURIComponent("Organization name is required.")}#letters`);
    if (!validColor(primary) || !validColor(accent)) {
      return res.redirect(`/settings?msg=${encodeURIComponent("Colours must be six-digit hexadecimal values.")}#letters`);
    }
    if (!/^[A-Z]{1,8}$/.test(refPrefix)) {
      return res.redirect(`/settings?msg=${encodeURIComponent("Reference prefix must be 1–8 letters.")}#letters`);
    }
    // PPR P1-5: sender identity + locale are organization-owned and now
    // actually applied to outgoing mail (From display name / Reply-To).
    const inboundAddress = String(req.body.inbound_address ?? "").trim().toLowerCase();
    if (inboundAddress && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inboundAddress)) {
      return res.redirect(`/settings?msg=${encodeURIComponent("The inbound address must be a valid email address.")}#letters`);
    }
    // Two organizations claiming one address would make routing a coin toss,
    // because the first match wins. Refuse it while it is still obvious which
    // organization is which — the whole identity save is withheld, not just
    // the address, so a half-applied identity can never exist.
    const claimant = inboundAddress ? repo.organizationForInboundAddress(inboundAddress) : null;
    if (claimant?.kind === "matched" && claimant.organizationId !== organizationId(req)) {
      return res.redirect(`/settings?msg=${encodeURIComponent(`That inbound address already belongs to another organization — nothing was saved.`)}#letters`);
    }
    repo.updateOrganization(organizationId(req), {
      name, refPrefix, theme: { primary, accent },
      fromName: String(req.body.from_name ?? ""),
      replyTo: String(req.body.reply_to ?? ""),
      locale: String(req.body.locale ?? ""),
      timezone: String(req.body.timezone ?? ""),
      inboundAddress,
    });
    repo.audit(null, req.staff!.username, "organization_identity_changed", `${name} (${primary}, ${accent})`);
    res.redirect(`/settings?msg=${encodeURIComponent("Organization identity saved.")}#letters`);
  });

  app.post("/settings/general", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    // EVERY field on this form is customer-owned: response targets, the
    // reminder ladder, retention, intake words, the name signed on mail. They
    // are written to the signed-in administrator's OWN organization and to
    // nothing else, so one tenant's numbers never become another's defaults.
    const orgId = ownOrganizationId(req);
    // Blank identity fields keep their current value (an empty ref prefix
    // would break ref generation); numbers are validated.
    const ignored: string[] = [];
    const numOk = (v: string) => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
    const ladderOk = (v: string) => v.split(",").every((p) => /^\d+$/.test(p.trim()) && Number(p.trim()) > 0);
    for (const key of [
      "institution_name", "sla_target_hours", "escalation_hours",
      "unanswered_target_hours", "followup_ladder_days", "retention_days",
      "intake_hotwords",
    ]) {
      if (typeof req.body[key] !== "string") continue;
      const v = String(req.body[key]).trim();
      if (["sla_target_hours", "escalation_hours", "unanswered_target_hours", "retention_days"].includes(key) && !numOk(v)) {
        ignored.push(key.replace(/_/g, " "));
        continue;
      }
      if (key === "followup_ladder_days" && !ladderOk(v)) {
        ignored.push(key.replace(/_/g, " "));
        continue;
      }
      repo.setOrganizationSetting(orgId, key, v);
      // The workspace NAME lives on the organization row; the name signed on
      // mail is the organization's own setting. Both are this tenant's.
      if (key === "institution_name" && v) repo.updateOrganization(orgId, { name: v });
    }
    repo.audit(null, req.staff!.username, "settings_changed", `organization ${orgId}: general settings updated`);
    res.redirect(
      `/settings?msg=${encodeURIComponent(
        ignored.length ? `Saved. Kept current value for: ${ignored.join(", ")} (blank or invalid input).` : "Settings saved."
      )}`
    );
  });

  app.post("/settings/webhook", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    // Strict like every other settings surface: an action this route does not
    // know is reported as "nothing changed", never quietly treated as a no-op
    // success — the two things it can do are destructive or rate-affecting.
    const back = (message: string) => res.redirect(`/settings?msg=${encodeURIComponent(message)}#webhook`);
    const organizationIdForStaff = req.staff!.organization_id ?? 1;
    const action = String(req.body.action ?? "");
    if (action === "rotate") {
      // One row update. Lookup is by value, so the previous URL is dead the
      // instant this returns: no cache to expire, no grace window, no restart.
      repo.setWebhookIngestKey(organizationIdForStaff, req.staff!.username);
      return back("A new ingest key is live. The previous webhook URL stopped working at that moment — update every form, Zap or scenario that used it.");
    }
    if (action === "limit") {
      const raw = String(req.body.webhook_rate_limit_per_minute ?? "").trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 10_000) {
        return back("Rate limit unchanged: enter a whole number of calls per minute between 1 and 10000.");
      }
      repo.setWebhookRateLimitPerMinute(organizationIdForStaff, Math.floor(Number(raw)));
      repo.audit(null, req.staff!.username, "settings_changed", `webhook ingest rate limit for organization ${organizationIdForStaff} → ${raw} per minute`);
      return back(`Rate limit saved for this organization: ${raw} requests per minute on the ingest address. Effective on the next request.`);
    }
    return back("Nothing changed: this form rotates the ingest key or sets the per-minute request budget.");
  });

  app.post("/settings/automation/global", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const mode = String(req.body.mode ?? "auto") === "draft" ? "draft" : "auto";
    const orgId = ownOrganizationId(req);
    // The rollout dial belongs to the CUSTOMER: releasing it for one workspace
    // must never release automated replies for every other workspace too.
    repo.setOrganizationSetting(orgId, "automation_mode", mode);
    repo.audit(null, req.staff!.username, "automation_changed", `organization ${orgId}: global automation mode → ${mode}`);
    res.redirect("/settings");
  });

  app.post("/settings/automation/category", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const cat = String(req.body.category ?? "");
    const mode = String(req.body.mode ?? "auto") === "draft" ? "draft" : "auto";
    if (cat) {
      const orgId = ownOrganizationId(req);
      repo.setAutomationMode(cat, mode, orgId);
      repo.audit(null, req.staff!.username, "automation_changed", `organization ${orgId}: category '${cat}' → ${mode}`);
    }
    res.redirect("/settings");
  });

  // ── Message categories: the ONLY labels Gemini may return ───────────────
  // Classification is a sensor: the model is handed this tenant's allow-list
  // and its answer is rejected unless it is on it. With no labels configured,
  // categorization stays deterministic keyword matching.
  const WORKFLOW_CATEGORY_KEYS: readonly string[] = EMAIL_CATEGORIES;
  // ── Phase D3 (Q7 step 2): inbound address -> case type ───────────────────
  // Tenant-guarded like every other configuration write: the acting admin can
  // only ever claim an address for their OWN organization's case types, and an
  // address another tenant already holds is refused rather than shared.
  app.post("/config/case-type-aliases/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    const back = (m: string) => `/config?tab=case-types&organization=${orgId}&msg=${encodeURIComponent(m)}#aliases`;
    const caseTypeId = Number(req.body.case_type_id);
    const result = repo.addCaseTypeAlias(orgId, caseTypeId, String(req.body.address ?? ""));
    if (!result.ok) return res.redirect(back(`Address was not added: ${result.reason}.`));
    repo.audit(null, req.staff!.username, "case_type_alias_added",
      `${result.address} → ${repo.caseTypeById(caseTypeId)?.code ?? `case type #${caseTypeId}`} (organization ${orgId})`);
    return res.redirect(back(`Mail to ${result.address} now opens ${repo.caseTypeById(caseTypeId)?.code ?? "that case type"}.`));
  });
  app.post("/config/case-type-aliases/retire", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    const back = (m: string) => `/config?tab=case-types&organization=${orgId}&msg=${encodeURIComponent(m)}#aliases`;
    const address = String(req.body.address ?? "").trim().toLowerCase();
    if (!repo.retireCaseTypeAlias(orgId, address)) return res.redirect(back("Unknown address for this organization — nothing changed."));
    repo.audit(null, req.staff!.username, "case_type_alias_retired", `${address} (record kept; it stops routing)`);
    return res.redirect(back(`${address} no longer routes mail. The record is kept.`));
  });

  app.post("/settings/categories/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    const back = (m: string) => `/settings?msg=${encodeURIComponent(m)}#categories`;
    if (!repo.getOrganization(orgId)) return res.redirect(back("Unknown organization — complete setup first."));
    const key = String(req.body.key ?? "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40);
    const label = String(req.body.label ?? "").trim().slice(0, 60);
    if (!/^[a-z0-9_]{2,40}$/.test(key)) return res.redirect(back("A category key is 2-40 characters: lowercase letters, digits, underscores."));
    if (!label) return res.redirect(back("A category needs a label staff can read."));
    repo.addEmailCategory(orgId, { key, label });
    const routed = WORKFLOW_CATEGORY_KEYS.includes(key);
    repo.audit(null, req.staff!.username, "email_category_added",
      `${key} ("${label}")${routed ? "" : " — not a workflow category, so messages carrying it route as 'other'"}`);
    return res.redirect(back(`Category "${label}" (${key}) added.${routed ? "" : " Note: only the built-in workflow categories drive routing; a custom label is recorded and routes as 'other'."}`));
  });
  app.post("/settings/categories/edit", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    const back = (m: string) => `/settings?msg=${encodeURIComponent(m)}#categories`;
    if (!repo.getOrganization(orgId)) return res.redirect(back("Unknown organization — complete setup first."));
    const key = String(req.body.key ?? "").trim();
    const label = String(req.body.label ?? "").trim();
    const current = repo.listEmailCategories(orgId).find((row) => row.key === key);
    if (!current) return res.redirect(back("Unknown category for this organization — nothing changed."));
    if (!label || label.length > 60) return res.redirect(back("A category label must be 1-60 characters."));
    if (label === current.label) return res.redirect(back(`Category "${key}" is unchanged.`));
    if (!repo.updateEmailCategoryLabel(orgId, key, label)) {
      return res.redirect(back("Category could not be updated — refresh the list and try again."));
    }
    repo.audit(null, req.staff!.username, "email_category_updated", `${key}: "${current.label}" → "${label}"`);
    return res.redirect(back(`Category label updated to "${label}". Its key and existing message history are unchanged.`));
  });

  app.post("/settings/categories/remove", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    const back = (m: string) => `/settings?msg=${encodeURIComponent(m)}#categories`;
    const key = String(req.body.key ?? "").trim();
    if (!repo.listEmailCategories(orgId).some((row) => row.key === key)) return res.redirect(back("Unknown category — nothing changed."));
    // Retired, not deleted: messages already labelled keep their label.
    repo.setEmailCategoryActive(orgId, key, false);
    repo.audit(null, req.staff!.username, "email_category_removed", `${key} (messages already labelled keep it)`);
    return res.redirect(back(`Category "${key}" retired — it is no longer offered to the classifier.`));
  });

  app.post("/settings/intake-deadline", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const name = String(req.body.name ?? "").trim();
    const deadline = String(req.body.deadline ?? "").trim();
    if (name) {
      // Garbage date strings produced Invalid Dates whose toISOString()
      // throws → 500. Validate first.
      const parsed = deadline ? new Date(`${deadline}T23:59:59Z`) : null;
      if (deadline && (parsed === null || isNaN(parsed.getTime()))) {
        return res.redirect("/config?tab=requirements&msg=invalid-deadline#intakes");
      }
      // Upsert: a window named in mail (or typed here) may not have a row yet.
      // An UPDATE-only write silently discarded the administrator's deadline
      // on any installation that had no pre-seeded windows.
      repo.addIntakeWithDeadline(name, parsed ? parsed.toISOString() : null, ownOrganizationId(req));
      repo.audit(null, req.staff!.username, "intake_deadline_changed", `${name} → ${deadline || "none"}`);
    }
    res.redirect("/config?tab=requirements#intakes");
  });

  // OR-7: templates moved to their own section (/templates). A stale POST to
  // the old endpoint is refused explicitly — never a silent write to a page
  // nobody is looking at.
  app.post("/settings/template", requireLogin, requireRole("admin"), csrfCheck, (_req, res) => {
    res.redirect("/templates?msg=" + encodeURIComponent("Templates are edited in the Templates section now — this old form no longer saves anything."));
  });

  // ── OR-7: Templates section — every outgoing type, one home ──────────────
  const tplBack = (key: string, m: string) =>
    `/templates?template=${encodeURIComponent(key)}&msg=${encodeURIComponent(m)}#tpl-${key}`;

  app.get("/templates", requireLogin, requireRole("admin"), (req, res) => {
    const key = String(req.query.template ?? "");
    const msg = req.query.msg ? String(req.query.msg) : undefined;
    res.send(templatesPage(c(req), repo.listTemplates(organizationId(req)).some((t) => t.key === key) ? key : undefined, msg));
  });

  app.post("/templates/save", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const key = String(req.body.key ?? "");
    const existing = repo.getTemplate(key, organizationId(req), req.body.case_type_id ? Number(req.body.case_type_id) : undefined);
    if (!existing) return res.redirect(`/templates?msg=${encodeURIComponent("Unknown template — nothing saved.")}`);
    const name = String(req.body.name ?? "").trim();
    const subject = String(req.body.subject ?? "").trim();
    const body = String(req.body.body ?? "").trim();
    if (!name || !subject || !body) return res.redirect(tplBack(key, "Template needs a name, a subject and a body — nothing saved."));
    const packRaw = String(req.body.attach_pack ?? "none").trim() || "none";
    const caseTypeId = req.body.case_type_id !== undefined ? Number(req.body.case_type_id) || 0 : existing.case_type_id;
    const inspection = inspectTemplate(`${subject}\n${body}`);
    if (inspection.malformedIncludes.length || inspection.unknownPartials.length) {
      const problems = [
        ...inspection.unknownPartials.map((partial) => `unknown partial {{> ${partial}}}`),
        ...inspection.malformedIncludes,
      ];
      return res.redirect(tplBack(key, `Template not saved: ${problems.join("; ")}. Use one of the documented partial includes.`));
    }
    try {
      // PPR P0-5 (E3 close): upsertTemplate validates the reference against
      // this organization's OWN attachment sets — unknown refs are refused.
      repo.upsertTemplate(key, name, subject, body, req.body.include_banner !== undefined, packRaw, organizationId(req), caseTypeId);
    } catch (e) {
      return res.redirect(tplBack(key, `Template not saved: ${(e as Error).message}`));
    }
    repo.audit(null, req.staff!.username, "template_changed", `${key}${packRaw !== "none" ? ` (+${packRaw} set)` : ""}${caseTypeId ? ` [profile #${caseTypeId}]` : ""}`);
    const unknown = inspection.unknownTokens.map((token) => `{${token}}`);
    const warn = unknown.length
      ? ` ⚠ Unknown placeholder${unknown.length === 1 ? "" : "s"} left in the text: ${unknown.join(", ")} — it will reach contacts as literal text.`
      : "";
    res.redirect(tplBack(key, `Template “${name}” saved.${warn}`));
  });

  // PPR P0-6: templates are not a closed enum — a case type can create the
  // keys it needs. The key is a stable machine name (like a variable name).
  app.post("/templates/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const key = String(req.body.key ?? "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const name = String(req.body.name ?? "").trim();
    const caseTypeId = Number(req.body.case_type_id ?? 0) || 0;
    if (!/^[a-z][a-z0-9_]{1,48}$/.test(key) || !name) {
      return res.redirect(`/templates?msg=${encodeURIComponent("A template needs a machine key (letters, digits, underscores) and a display name.")}`);
    }
    if (repo.getTemplate(key, organizationId(req), caseTypeId || undefined)) {
      return res.redirect(`/templates?template=${encodeURIComponent(key)}&msg=${encodeURIComponent("That key already exists for this organization — opening it instead.")}`);
    }
    repo.upsertTemplate(key, name, `Subject for ${name}`, `Hello {name},\n\n\n\nKind regards,\n{institution}`, true, "none", organizationId(req), caseTypeId);
    repo.audit(null, req.staff!.username, "template_created", `${key}${caseTypeId ? ` [profile #${caseTypeId}]` : ""}`);
    res.redirect(`/templates?template=${encodeURIComponent(key)}&msg=${encodeURIComponent(`Template “${name}” created — its first version is its saved default.`)}`);
  });

  // Recovery for an organization created before starter templates were seeded
  // with it (or one whose templates were deleted): idempotent, own tenant only.
  app.post("/templates/seed-starters", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    if (!repo.getOrganization(orgId)) {
      return res.redirect(`/templates?msg=${encodeURIComponent("Unknown organization — complete setup first.")}`);
    }
    const before = repo.listTemplates(orgId).length;
    seedStarterTemplates(repo, orgId);
    const added = repo.listTemplates(orgId).length - before;
    repo.audit(null, req.staff!.username, "templates_seeded", `${added} starter template(s) added; ${before} already present`);
    return res.redirect(`/templates?msg=${encodeURIComponent(added
      ? `Added ${added} starter template(s) — edit the wording before anything goes out.`
      : "Every starter template is already present — nothing was overwritten.")}`);
  });

  // One-click process templates (applications / hiring / generic). Safe defaults, human review first.
  app.post("/setup/process-template", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = ownOrganizationId(req);
    if (!repo.getOrganization(orgId)) {
      return res.redirect(`/?msg=${encodeURIComponent("Unknown organization — complete setup first.")}`);
    }
    // Validated against the catalogue itself, so a fourth template cannot be
    // added to seed.ts and silently rejected here.
    const raw = String(req.body.template ?? "applications").trim().toLowerCase();
    const allowed = new Set<string>(PROCESS_TEMPLATES.map((t) => t.id));
    const templateId = (allowed.has(raw) ? raw : "applications") as ProcessTemplateId;
    try {
      const result = seedProcessTemplate(repo, orgId, templateId);
      repo.audit(null, req.staff!.username, "process_template_seeded",
        result.created
          ? `Created process template "${result.templateName}" (${result.caseTypeCode}) with documents and reply templates`
          : `Process template already present (${result.caseTypeCode}) — templates refreshed`);
      const msg = result.created
        ? `“${result.templateName}” is ready. Cases can now be received and reviewed.`
        : `“${result.templateName}” was already set up. Nothing was overwritten.`;
      return res.redirect(`/?msg=${encodeURIComponent(msg)}`);
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      return res.redirect(`/?msg=${encodeURIComponent("Could not set up process template: " + err)}`);
    }
  });

  app.post("/templates/reset", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const key = String(req.body.key ?? "");
    // PPR P0-6: "Reset to default" restores the case type's OWN default —
    // the snapshot captured when the template was created — not a shared
    // global wording. Rows without a snapshot fall back to the shipped
    // operational defaults.
    const snap = repo.templateDefaultSnapshot(key, organizationId(req));
    const def = snap ?? TEMPLATE_DEFAULTS[key];
    if (!def) return res.redirect(`/templates?msg=${encodeURIComponent("No default exists for that template — nothing to reset.")}`);
    const existingRow = repo.getTemplate(key, organizationId(req));
    repo.upsertTemplate(key, def.name, def.subject, def.body, Boolean(def.include_banner), def.attach_pack, organizationId(req), existingRow?.case_type_id ?? 0);
    repo.audit(null, req.staff!.username, "template_reset", `${key} → ${snap ? "profile default" : "shipped default"}`);
    res.redirect(tplBack(key, `“${def.name}” reset to ${snap ? "its own default" : "the official default"}.`));
  });

  // ── Staff management (admin) ─────────────────────────────────────────────

  // OR-8: save a staff member's ENTIRE case-type scope in one action.
  // H-3: every /staff/* route resolves its target only inside the acting
  // administrator's own organization — an org-1 admin can never act on an
  // org-2 account by guessing its id.
  app.post("/staff/scopes", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const staffId = Number(req.body.staff_id);
    const member = repo.staffInOrganization(staffId, organizationId(req));
    if (!member) return res.redirect("/staff?msg=" + encodeURIComponent("Unknown staff member — nothing saved."));
    // An administrator who cannot see every case type cannot reach the
    // configuration that would give it back — refuse rather than lock out.
    if (member.role === "admin") {
      return res.redirect(`/staff?msg=${encodeURIComponent("Administrators always see every case type — nothing saved.")}#scopes`);
    }
    const raw = req.body.case_types;
    const requested = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
    // Only real case types of THIS organization can be scoped — a typo'd code
    // would silently hide cases forever otherwise.
    const known = new Set(repo.listCaseTypes(organizationId(req)).map((t) => t.code.toUpperCase()));
    const unknown = requested.filter((x) => !known.has(x));
    if (unknown.length) {
      return res.redirect(`/staff?msg=${encodeURIComponent(`Unknown case type(s): ${unknown.join(", ")} — nothing saved.`)}#scopes`);
    }
    const mode = String(req.body.scope_mode ?? "");
    const restoreFull = mode === "unscoped";
    // "No access" is reachable, but only by pressing the button that says so.
    // An empty selection on a plain save must not silently empty someone's
    // desk — that reads as "the cases disappeared".
    if (!restoreFull && mode !== "none" && !requested.length) {
      return res.redirect(`/staff?msg=${encodeURIComponent(`Tick at least one case type, or choose “every case type” — ${member.display_name}'s scope was left alone.`)}#scopes`);
    }
    if (restoreFull) repo.clearCaseTypeScopes(staffId);
    else repo.setCaseTypeScopes(staffId, mode === "none" ? [] : requested);
    repo.audit(null, req.staff!.username, "scope_changed",
      `${member.username}: ${restoreFull ? "scope cleared (full visibility)" : requested.length ? requested.join(", ") : "no access"}`);
    res.redirect(`/staff?msg=${encodeURIComponent(restoreFull
      ? `${member.display_name} now sees every case type again.`
      : requested.length
        ? `${member.display_name} now sees ${requested.length} case type${requested.length === 1 ? "" : "s"}: ${requested.join(", ")}.`
        : `${member.display_name} now sees no case types — the queues stay empty until a scope is set.`)}#scopes`);
  });

  app.get("/staff", requireLogin, requireRole("admin"), (req, res) =>
    res.send(staffPage(c(req), req.query.msg ? String(req.query.msg) : undefined))
  );

  // PPR P1-8: grant/revoke the four automation permissions per staff member.
  // H-3: only the acting organization's staff are read or granted.
  app.post("/staff/permissions", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    for (const st of repo.listStaff(organizationId(req))) {
      if (st.role === "admin") continue; // admins implicitly hold all four
      const grants: Permission[] = [];
      for (const p of PERMISSIONS) {
        if (String((req.body as Record<string, string>)[`perm_${st.id}_${p}`] ?? "") === "1") grants.push(p);
      }
      repo.setPermissions(st.id, grants);
    }
    repo.audit(null, req.staff!.username, "staff_permissions_saved", "automation permissions updated");
    res.redirect("/staff?msg=" + encodeURIComponent("Automation permissions saved."));
  });

  // H-2: the new account belongs to the ACTING admin's organization — never
  // a hard-coded tenant. Usernames stay globally unique (the column is
  // UNIQUE), so the clash check still looks across every tenant.
  app.post("/staff/add", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const username = normalizeUsername(String(req.body.username ?? ""));
    const displayName = String(req.body.display_name ?? "").trim();
    const password = String(req.body.password ?? "");
    const confirmation = String(req.body.confirm ?? "");
    const role = String(req.body.role) === "admin" ? "admin" : "user";
    const staffMsg = (m: string) => `/staff?msg=${encodeURIComponent(m)}`;
    if (!username) return res.redirect(staffMsg("Username is required."));
    if (!USERNAME_RE.test(username)) return res.redirect(staffMsg("Username may contain letters, digits, dots, dashes and underscores (2–32 chars)."));
    if (displayName.length < 2 || displayName.length > 80) return res.redirect(staffMsg("Display name must be 2–80 characters."));
    if (!password || password.length < 8) return res.redirect(staffMsg(`Password for “${username}” must be at least 8 characters.`));
    if (password !== confirmation) return res.redirect(staffMsg(`Passwords for “${username}” do not match.`));
    if (repo.getStaffByUsername(username)) return res.redirect(staffMsg(`Username “${username}” is already taken.`));
    const orgId = organizationId(req);
    const passwordHash = hashPassword(password);
    try {
      repo.db.transaction(() => {
        if (enforcePlanLimits()) assertPlanCapacity(repo.db, orgId, "staff");
        repo.createStaff(username, displayName, passwordHash, role, false, orgId);
      }).immediate();
    } catch (error) {
      if (error instanceof PlanLimitExceededError) {
        repo.audit(null, req.staff!.username, "plan_limit_reached", `organization ${orgId}: active staff allowance reached`);
        const limit = getPlanUsage(repo.db, orgId).limits.staff;
        return res.redirect(staffMsg(`The plan includes ${limit} active staff accounts. Deactivate an account or review Billing before inviting another.`));
      }
      throw error;
    }
    repo.audit(null, req.staff!.username, "staff_created", `${username} (${role}) in organization ${orgId}`);
    res.redirect(staffMsg(`Staff account “${username}” created (${role}).`));
  });

  /** Platform operators are not an institution's to disable, demote or reset. */
  const protectedFromTenant = (actor: Request["staff"], target: { is_platform_admin?: boolean; username: string }): string | null => {
    // SQLite returns 0/1 here; compare by truthiness, never `=== true`.
    if (Boolean(target.is_platform_admin) && actor?.is_platform_admin !== true) {
      return `${target.username} is a platform operator — a tenant administrator cannot change that account.`;
    }
    return null;
  };

  app.post("/staff/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const s = repo.staffInOrganization(Number(req.body.id), organizationId(req));
    const staffMsg = (m: string) => `/staff?msg=${encodeURIComponent(m)}`;
    if (!s) return res.redirect("/staff");
    if (s.id === req.staff!.id) return res.redirect(staffMsg("You cannot disable your own account."));
    const refused = protectedFromTenant(req.staff, s);
    if (refused) return res.redirect(staffMsg(refused));
    // An institution that disables its last administrator locks itself out and
    // needs the platform operator to recover it. Refuse, and say why.
    if (s.active === 1 && s.role === "admin" && repo.activeAdminCount(organizationId(req)) <= 1) {
      return res.redirect(staffMsg("This is the only active administrator — create or promote another administrator first."));
    }
    const activating = s.active !== 1;
    try {
      repo.db.transaction(() => {
        if (activating && enforcePlanLimits()) assertPlanCapacity(repo.db, organizationId(req), "staff");
        repo.setStaffActive(s.id, activating);
        if (!activating) repo.purgeStaffSessions(s.id);
      }).immediate();
    } catch (error) {
      if (error instanceof PlanLimitExceededError) {
        repo.audit(null, req.staff!.username, "plan_limit_reached", `organization ${organizationId(req)}: active staff allowance reached`);
        const limit = getPlanUsage(repo.db, organizationId(req)).limits.staff;
        return res.redirect(staffMsg(`The plan includes ${limit} active staff accounts. Deactivate an account or review Billing before reactivating another.`));
      }
      throw error;
    }
    repo.audit(null, req.staff!.username, "staff_toggled", `${s.username} → ${activating ? "active" : "disabled"}`);
    res.redirect(staffMsg(`${s.display_name} is now ${activating ? "active" : "disabled"}.`));
  });

  // Ownership transfer / role change. Without this an institution can never
  // promote a successor or demote a departed administrator — only disable
  // accounts, which leaves a "who owns this tenant?" hole.
  app.post("/staff/role", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const staffMsg = (m: string) => `/staff?msg=${encodeURIComponent(m)}`;
    const target = repo.staffInOrganization(Number(req.body.id), organizationId(req));
    if (!target) return res.redirect(staffMsg("Unknown staff member — nothing changed."));
    if (target.id === req.staff!.id) return res.redirect(staffMsg("You cannot change your own role — ask another administrator."));
    const refused = protectedFromTenant(req.staff, target);
    if (refused) return res.redirect(staffMsg(refused));
    const nextRole = String(req.body.role) === "admin" ? "admin" : "user";
    if (target.role === nextRole) return res.redirect(staffMsg(`${target.display_name} is already ${nextRole === "admin" ? "an administrator" : "a staff member"}.`));
    if (nextRole === "user" && target.role === "admin" && repo.activeAdminCount(organizationId(req)) <= 1) {
      return res.redirect(staffMsg("This is the only active administrator — promote someone else first."));
    }
    repo.setStaffRole(target.id, nextRole);
    repo.audit(null, req.staff!.username, "staff_role_changed", `${target.username}: ${target.role} → ${nextRole}`);
    res.redirect(staffMsg(`${target.display_name} is now ${nextRole === "admin" ? "an administrator" : "a staff member"}.`));
  });

  app.post("/staff/display-name", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const staffMsg = (m: string) => `/staff?msg=${encodeURIComponent(m)}`;
    const member = repo.listStaff(organizationId(req)).find((st) => st.id === Number(req.body.id));
    if (!member) return res.redirect(staffMsg("Unknown staff member — nothing changed."));
    const name = String(req.body.display_name ?? "").trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 80) return res.redirect(staffMsg("A display name must be 2–80 characters — nothing changed."));
    if (name === member.display_name) return res.redirect(staffMsg(`${member.display_name}'s name is unchanged.`));
    const before = member.display_name;
    repo.setStaffDisplayName(member.id, name);
    repo.audit(null, req.staff!.username, "staff_display_name_changed", `${member.username}: “${before}” → “${name}”`);
    res.redirect(staffMsg(`${before} is now shown as “${name}”.`));
  });

  app.post("/staff/password", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const id = Number(req.body.id);
    const staffMsg = (m: string) => `/staff?msg=${encodeURIComponent(m)}`;
    const password = String(req.body.password ?? "");
    const confirm = String(req.body.confirm ?? "");
    const target = repo.staffInOrganization(id, organizationId(req));
    if (!target) return res.redirect(staffMsg("Unknown staff member."));
    const refusedTarget = protectedFromTenant(req.staff, target);
    if (refusedTarget) return res.redirect(staffMsg(refusedTarget));
    // Same rules as first-run setup — one rulebook for every password write.
    if (password.length < 8) return res.redirect(staffMsg(`Password for “${target.username}” must be at least 8 characters.`));
    if (password !== confirm) return res.redirect(staffMsg(`The passwords do not match — nothing changed.`));
    repo.setStaffPassword(id, hashPassword(password));
    // Session hygiene: an admin reset (stolen laptop, offboarding, suspected
    // compromise) must end the member's live sessions — the self-service
    // reset-code path already purges; this path has to agree with it.
    const ended = repo.purgeStaffSessions(id);
    repo.audit(null, req.staff!.username, "staff_password_reset", `user #${id}; ${ended} session(s) ended`);
    res.redirect(staffMsg(`Password reset for “${target.username}” — their open sessions were ended.`));
  });

  // Forgot password: issue a one-time code for a member. Deliberately a
  // 200 re-render, NOT a redirect — the code is shown exactly once, in the
  // response body, and must never appear in a URL (history/Referer).
  app.post("/staff/reset-code", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const target = repo.staffInOrganization(Number(req.body.id), organizationId(req));
    if (!target) return res.send(staffPage(c(req), "Unknown staff member — no code issued."));
    const refusedTarget = protectedFromTenant(req.staff, target);
    if (refusedTarget) return res.send(staffPage(c(req), refusedTarget));
    const code = repo.issueResetCode(target.id, req.staff!.username);
    repo.audit(null, req.staff!.username, "password_reset_code_issued", `for ${target.username}`);
    res.send(staffPage(c(req), `Reset code issued for “${target.username}”.`, code));
  });

  // ── Exports (feature 38) ─────────────────────────────────────────────────

  const csv = (res: Response, filename: string, header: string[], rows: Array<Array<string | number | null>>, opts: { note?: string } = {}) => {
    // Quote doubling for CSV, plus a leading apostrophe for cells that begin
    // with formula characters — otherwise a name like "=HYPERLINK(...)"
    // executes when staff open the export in Excel (CSV formula injection).
    const q = (v: string | number | null) => {
      let s = String(v ?? "");
      if (/^[=+\-@\t]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = [header, ...rows].map((r) => r.map(q).join(","));
    // A leading "#" note keeps the warning INSIDE the file that leaves the
    // building (headers are invisible once someone forwards the CSV). The
    // evaluation harness skips comment lines before the header row.
    const body = [...(opts.note ? [`#${opts.note}`] : []), ...lines].join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(body);
  };

  app.get("/export/applicants.csv", requireLogin, requireRole("admin"), (req, res) => {
    // Realm + case-type scope, like every other admin list — an admin in one
    // realm must not be able to pull the whole other realm's PII to CSV.
    const demo = req.staff!.demo ?? 0;
    const scope = repo.caseScopeFor(req.staff!);
    const rows = repo.allApplicants(demo, scope);
    // Two aggregate queries for the whole export — never 2N per-applicant
    // lookups on a synchronous connection.
    const caseTypeCodes = new Map(repo.listCaseTypes(organizationId(req)).map((t) => [t.id, t.code] as [number, string]));
    const docCounts = repo.documentCountsByApplicant();
    const flagTypes = repo.activeFlagTypesByApplicant();
    csv(
      res,
      "applicants.csv",
      ["ref_number", "name", "email", "phone", "case_type", "window", "lifecycle", "triage", "priority", "assigned_to", "active_docs", "flags", "created_at"],
      rows.map((a) => [
        a.ref_number, a.full_name, a.email_address, a.phone, caseTypeCodes.get(a.case_type_id ?? 0) ?? "", a.intake, a.lifecycle, a.triage,
        a.priority, a.assigned_to ? repo.getStaff(a.assigned_to)?.username ?? "" : "",
        docCounts.get(a.id) ?? 0,
        (flagTypes.get(a.id) ?? []).join("; "),
        a.created_at,
      ])
    );
  });

  // Phase D1 (Q6): the labelled-measurement input for scripts/eval-classifier.ts.
  // Admin-only, this organization's mail only, capped, audited, and marked as
  // the personal data it is — an export of message bodies is the most sensitive
  // file this console can produce.
  const LABELS_DEFAULT_LIMIT = 200;
  const LABELS_MAX_LIMIT = 1000;
  app.get("/export/labels.csv", requireLogin, requireRole("admin"), (req, res) => {
    const orgId = ownOrganizationId(req);
    const requested = Number(req.query.limit ?? LABELS_DEFAULT_LIMIT);
    const limit = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), LABELS_MAX_LIMIT)
      : LABELS_DEFAULT_LIMIT;
    const rows = repo.labelableMessages(orgId, limit);
    repo.audit(null, req.staff!.username, "labels_exported",
      `${rows.length} inbound message(s) of organization ${orgId} (limit ${limit}) — the file contains message text, i.e. personal data`);
    // Header values must stay ASCII (Node rejects anything else).
    res.setHeader("X-Personal-Data", "real message subjects and bodies - handle per README.md#classifier-evaluation-and-personal-data-handling");
    csv(
      res,
      "labels.csv",
      ["id", "subject", "body", "true_category"],
      rows.map((r) => [r.id, r.subject, r.body, ""]),
      {
        note: " PERSONAL DATA: real subjects and bodies. Remove names, phone numbers, addresses, ID/reference numbers and account numbers before this file leaves your machine; keep it out of version control (labels/ and *.labels.csv are git-ignored) and delete it after labelling. Fill true_category with one of the eight keys using the tie-breaks in README.md#classifier-evaluation-and-personal-data-handling, then score it with scripts/eval-classifier.ts. true_category is deliberately blank: labelling before reading the machine's answer is what makes the measurement honest.",
      }
    );
  });

  app.get("/export/queue.csv", requireLogin, requireRole("admin"), (req, res) => {
    const demo = req.staff!.demo ?? 0;
    const scope = repo.caseScopeFor(req.staff!);
    const rows = repo.queueView(demo, scope);
    csv(
      res,
      "review-queue.csv",
      ["ref_number", "name", "email", "verdict", "priority", "flags", "sla_due", "escalated"],
      rows.map((r) => [r.ref_number, r.full_name, r.email_address, r.computed_status, r.priority, r.flag_summary, r.sla_due_at, r.escalated])
    );
  });

  app.get("/export/audit.csv", requireLogin, requireRole("admin"), (req, res) => {
    // Case-linked rows must belong to the caller's visible realm. Unlinked
    // service-level rows are excluded; staff rows are included only when the
    // actor is pinned to this tenant. Primary-workspace admins can switch
    // tenants, but audit_log does not record the active workspace at write time.
    const demo = req.staff!.demo ?? 0;
    const scope = repo.caseScopeFor(req.staff!);
    const callerOrgId = organizationId(req);
    const visible = new Set(repo.allApplicants(demo, scope).map((a) => a.id));
    const rows = repo
      .recentAudit(10000)
      .filter((r) => {
        if (r.applicant_id !== null) return visible.has(r.applicant_id);
        const actor = repo.getStaffByUsername(r.actor);
        const actorOrganizationId = actor?.organization_id ?? 1;
        // Primary-workspace admins can switch tenants, but audit_log does not
        // record the active workspace at write time. Do not infer ownership of
        // their unlinked actions from their home organization alone.
        const actorMaySwitchOrganization = actor?.role === "admin" && actorOrganizationId === 1;
        return Boolean(actor && !actorMaySwitchOrganization && actorOrganizationId === callerOrgId && (actor.demo ?? 0) === demo);
      });
    csv(res, "audit.csv", ["at", "actor", "event", "detail", "applicant_id"], rows.map((r) => [r.at, r.actor, r.event, r.detail, r.applicant_id]));
  });

  // Full organization-scoped JSON export remains available to administrators
  // when product access is expired. Provider credentials, sessions, password
  // hashes, webhook keys and encrypted card authorizations are excluded.
  app.get("/export/workspace.json", requireLogin, requireRole("admin"), async (req, res) => {
    const orgId = organizationId(req);
    const organization = repo.db.prepare(`SELECT id, name, logo, ref_prefix, theme, from_name, reply_to, locale, timezone, inbound_address, created_at
      FROM organizations WHERE id=?`).get(orgId);
    if (!organization) return res.status(404).send("Workspace not found.");
    const rows = (sql: string, ...params: unknown[]) => repo.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const realmDemo = req.staff!.demo ?? 0;
    const realmApplicantQuery = `SELECT id FROM applicants WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=?`;
    const realmStaffQuery = `SELECT id FROM staff_users WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=?`;
    const applicantRows = rows(`SELECT * FROM applicants WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=? ORDER BY id`, orgId, realmDemo);
    const scopedAttachmentWhere = `organization_id=? AND (applicant_id IN (${realmApplicantQuery})${realmDemo === 0 ? " OR applicant_id IS NULL" : ""})`;
    const scopedAttachmentParams = [orgId, orgId, realmDemo];
    const emailRows = rows(`SELECT * FROM emails WHERE organization_id=? AND (applicant_id IN (${realmApplicantQuery})${realmDemo === 0 ? " OR applicant_id IS NULL" : ""}) ORDER BY id`, orgId, orgId, realmDemo);
    const staffRows = rows(`SELECT id,username,display_name,role,active,demo,organization_id,case_type_scope_mode
      FROM staff_users WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=? ORDER BY id`, orgId, realmDemo);
    const caseScopedRows = (table: string) => rows(
      `SELECT t.* FROM ${table} t WHERE t.applicant_id IN (${realmApplicantQuery}) ORDER BY t.rowid`, orgId, realmDemo
    );
    const staffScopedRows = (table: string) => rows(
      `SELECT t.* FROM ${table} t WHERE t.staff_id IN (${realmStaffQuery}) ORDER BY t.rowid`, orgId, realmDemo
    );
    const notificationRows = rows(`SELECT * FROM notifications WHERE organization_id=? AND demo=? AND (
        (applicant_id IN (${realmApplicantQuery}) AND (staff_id IS NULL OR staff_id IN (${realmStaffQuery})))
        OR (applicant_id IS NULL AND staff_id IN (${realmStaffQuery}))
        OR (applicant_id IS NULL AND staff_id IS NULL)
      ) ORDER BY id`, orgId, realmDemo, orgId, realmDemo, orgId, realmDemo, orgId, realmDemo);
    const caseTypes = rows(`SELECT * FROM case_types WHERE organization_id=? ORDER BY id`, orgId);
    const caseTypeRows = (table: string) => rows(
      `SELECT t.* FROM ${table} t WHERE t.case_type_id IN (SELECT id FROM case_types WHERE organization_id=?) ORDER BY t.rowid`, orgId
    );
    const attachmentSets = rows(`SELECT * FROM attachment_sets WHERE organization_id=? ORDER BY position,id`, orgId).map((set) => ({
      ...set,
      files: rows(`SELECT id, filename, mime, provenance, position, content FROM attachment_set_files WHERE set_id=? ORDER BY position,id`, Number(set.id)).map((file) => {
        const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content as Uint8Array);
        const { content: _content, ...metadata } = file;
        return { ...metadata, content_base64: content.toString("base64") };
      }),
    }));
    const organizationPackSlots = rows(`SELECT key, filename, mime, updated_at, content FROM organization_pack_slots WHERE organization_id=? ORDER BY key`, orgId).map((file) => {
      const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content as Uint8Array);
      const { content: _content, ...metadata } = file;
      return { ...metadata, content_base64: content.toString("base64") };
    });
    const billingSubscription = repo.db.prepare(`SELECT organization_id,status,provider,billing_email,card_brand,card_last4,card_verified_at,
      trial_started_at,trial_ends_at,current_period_start,current_period_end,current_period_verified,cancel_at_period_end,cancelled_at,
      consent_version,consented_at,last_payment_status,last_payment_reference,last_failure_code,entitlement_revoked_at,created_at,updated_at
      FROM billing_subscriptions WHERE organization_id=?`).get(orgId);
    const billingPayments = rows(`SELECT provider,provider_reference,idempotency_key,kind,amount_minor,currency,status,period_start,period_end,
      paid_at,failure_code,refund_status,created_at,updated_at FROM billing_payments WHERE organization_id=? ORDER BY id`, orgId);
    const billingCheckoutAttempts = rows(`SELECT provider,provider_reference,purpose,billing_email,consent_version,consented_at,status,
      failure_code,expires_at,created_at,updated_at FROM billing_checkout_attempts WHERE organization_id=? ORDER BY id`, orgId);
    const billingAuditEvents = rows(`SELECT actor,event,from_state,to_state,provider_reference,correlation_id,detail,at
      FROM billing_audit_events WHERE organization_id=? ORDER BY id`, orgId);
    const mailboxConnections = rows(`SELECT mailbox_address,active,connected_at FROM organization_mailbox_connections WHERE organization_id=? ORDER BY mailbox_address`, orgId);
    const onboardingProgress = repo.db.prepare(`SELECT organization_id,templates_reviewed_at,templates_reviewed_hash,web_form_enabled,
      sample_case_id,sample_expected_queue,sample_verified_queue,ready_at,updated_at FROM onboarding_progress WHERE organization_id=?`).get(orgId) ?? null;
    const aiUsageEvents = rows(`SELECT purpose,model,input_bytes,created_at FROM ai_usage_events WHERE organization_id=? ORDER BY id`, orgId);
    // Delivery metadata is validated caller-supplied tenant data, not an
    // authentication secret. Preserve it for portability, but keep it inside
    // this admin-only export: callers may have placed personal data in it.
    const realmWebhookPredicate = `(applicant_id IN (${realmApplicantQuery})${realmDemo === 0 ? " OR applicant_id IS NULL" : ""})`;
    const webhookClaims = rows(`SELECT external_id,applicant_id,ref_number,claimed_at FROM webhook_claims
      WHERE organization_id=? AND ${realmWebhookPredicate} ORDER BY claimed_at`, orgId, orgId, realmDemo);
    const webhookDeliveries = rows(`SELECT received_at,outcome,status_code,external_id,sender_email,case_type_code,ref_number,
      applicant_id,detail,payload_bytes,metadata FROM webhook_deliveries WHERE organization_id=? AND ${realmWebhookPredicate} ORDER BY id`, orgId, orgId, realmDemo);
    const processedEmailRows = realmDemo === 0
      ? rows(`SELECT email_id,thread_id,processed_at FROM processed_emails WHERE organization_id=? ORDER BY processed_at`, orgId)
      : [];
    const planUsage = getPlanUsage(repo.db, orgId);
    const payloadStart = {
      format: "project-aa-workspace-export-v1",
      exported_at: new Date().toISOString(),
      notice: "Personal and operational data. Store securely. This export excludes credentials and authentication secrets.",
      organization,
      staff: staffRows,
      staff_case_type_scopes: staffScopedRows("staff_case_type_scopes"),
      staff_permissions: staffScopedRows("staff_permissions"),
      case_types: caseTypes,
      document_definitions: caseTypeRows("document_definitions"),
      workflow_rules: rows(`SELECT * FROM workflow_rules WHERE organization_id=? ORDER BY position,id`, orgId),
      categories: rows(`SELECT * FROM organization_categories WHERE organization_id=? ORDER BY key`, orgId),
      document_axes: rows(`SELECT * FROM organization_document_axes WHERE organization_id=? ORDER BY axis_key`, orgId),
      intakes: rows(`SELECT * FROM intakes WHERE organization_id=? ORDER BY name`, orgId),
      inbound_aliases: rows(`SELECT id,case_type_id,address,active,created_at FROM case_type_aliases WHERE organization_id=? ORDER BY id`, orgId),
      templates: rows(`SELECT * FROM organization_templates WHERE organization_id=? ORDER BY key`, orgId),
      attachment_sets: attachmentSets,
      organization_pack_slots: organizationPackSlots,
      applicants: applicantRows,
      documents: caseScopedRows("documents"),
      applicant_threads: caseScopedRows("applicant_threads"),
      emails: emailRows,
      notifications: notificationRows,
      processed_emails: processedEmailRows,
      mailbox_connections: mailboxConnections,
      onboarding_progress: onboardingProgress,
      usage: planUsage,
      ai_usage_events: aiUsageEvents,
      webhook_claims: webhookClaims,
      webhook_deliveries: webhookDeliveries,
    };
    const payloadEnd = {
      status_history: caseScopedRows("status_history"),
      notes: caseScopedRows("notes"),
      tasks: caseScopedRows("tasks"),
      flags: caseScopedRows("flags"),
      decision_logs: caseScopedRows("decision_logs"),
      evaluations: caseScopedRows("evaluations"),
      outbox: caseScopedRows("outbox"),
      // The delivery-intent ledger is operational evidence (was this mail
      // actually sent?) — it must survive export like the audit trail does.
      delivery_attempts: caseScopedRows("delivery_attempts"),
      audit: caseScopedRows("audit_log"),
      billing: {
        subscription: billingSubscription ?? null,
        payments: billingPayments,
        checkout_attempts: billingCheckoutAttempts,
        audit_events: billingAuditEvents,
      },
    };
    const attachmentCount = (repo.db.prepare(`SELECT COUNT(*) AS n FROM inbound_attachments WHERE ${scopedAttachmentWhere}`)
      .get(...scopedAttachmentParams) as { n: number }).n;
    repo.audit(null, req.staff!.username, "workspace_exported", `organization ${orgId}: ${applicantRows.length} case(s), ${attachmentCount} original attachment(s)`);
    setNoStore(res);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="workspace-${orgId}-export.json"`);

    // Stream the original blobs one at a time. A tenant at the provisional 1 GiB
    // storage allowance must not need a second full-size in-memory JSON copy to
    // recover its data.
    const writeChunk = async (chunk: string): Promise<void> => {
      if (res.destroyed) throw new Error("workspace export client disconnected");
      if (res.write(chunk)) return;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          res.off("drain", onDrain);
          res.off("close", onClose);
          res.off("error", onError);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); reject(new Error("workspace export client disconnected")); };
        const onError = (error: Error) => { cleanup(); reject(error); };
        res.once("drain", onDrain);
        res.once("close", onClose);
        res.once("error", onError);
        if (res.destroyed) onClose();
      });
    };
    try {
      await writeChunk("{");
      let firstField = true;
      const writeFields = async (fields: Record<string, unknown>): Promise<void> => {
        for (const [key, value] of Object.entries(fields)) {
          await writeChunk(`${firstField ? "" : ","}${JSON.stringify(key)}:${JSON.stringify(value)}`);
          firstField = false;
        }
      };
      await writeFields(payloadStart);
      await writeChunk(`${firstField ? "" : ","}"original_attachments":[`);
      firstField = false;
      const originalFiles = repo.db.prepare(`SELECT id, applicant_id, message_id, attachment_index, filename, mime, byte_size, sha256, received_at, content
        FROM inbound_attachments WHERE ${scopedAttachmentWhere} ORDER BY id`).iterate(...scopedAttachmentParams) as IterableIterator<Record<string, unknown>>;
      let firstAttachment = true;
      for (const file of originalFiles) {
        const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content as Uint8Array);
        const { content: _content, ...metadata } = file;
        await writeChunk(`${firstAttachment ? "" : ","}${JSON.stringify({ ...metadata, content_base64: content.toString("base64") })}`);
        firstAttachment = false;
      }
      await writeChunk("]");
      await writeFields(payloadEnd);
      await writeChunk("}");
      res.end();
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        log(`workspace_export_stream_failed error=${error instanceof Error ? error.name : "Error"}`, "error");
        res.destroy();
        return;
      }
      throw error;
    }
  });

  // A readiness probe that only proves the event loop is alive is worse than
  // none: a locked, corrupted or read-only database still reports healthy and
  // no supervisor or uptime monitor ever notices. Probe the database for real,
  // and answer 503 so orchestrators can act on it.
  app.get("/healthz", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const started = process.uptime();
    try {
      const probe = repo.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      if (probe?.ok !== 1) throw new Error("database probe returned no row");
      res.json({ ok: true, database: "ok", uptimeSeconds: Math.round(started) });
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      // Name only: health endpoints are usually unauthenticated.
      res.status(503).json({ ok: false, database: "unavailable", error: name, uptimeSeconds: Math.round(started) });
    }
  });

  // ── Public webhook ingest (Phase 18) ─────────────────────────────────────
  // Unauthenticated by design — the permanent per-organization key in the path
  // IS the credential, which is why it never appears in a log line, an audit row
  // or this response body. Everything the payload carries is treated as hostile
  // until src/web/webhook.ts has validated it, and the submission then runs
  // through the same processEmail path as a real message: no gate is skipped and
  // nothing in this endpoint can decide a case.
  const declaredBytes = (req: Request): number => {
    const lengthHeader = Number(req.headers["content-length"]);
    if (Number.isFinite(lengthHeader) && lengthHeader > 0) return Math.floor(lengthHeader);
    try { return Buffer.byteLength(JSON.stringify(req.body ?? {}), "utf8"); } catch { return 0; }
  };
  const webhookLimiter = new RateWindow({ windowMs: 60_000 });
  const ingestJson = express.json({ limit: ingestPayloadLimit });
  const ingestForm = express.urlencoded({ extended: false, limit: ingestPayloadLimit });
  const parseIngestBody: RequestHandler = (req, res, next) => {
    const isJson = String(req.headers["content-type"] ?? "").toLowerCase().includes("json");
    const parser = isJson ? ingestJson : ingestForm;
    const refuse = (error?: unknown): void => {
      const message = String((error as Error)?.message ?? error);
      setNoStore(res);
      // 413/400 in the API's own shape: the parser's error text names byte
      // limits, internal types and stack traces, which is the caller's business
      // only as far as "your body was refused".
      if (/too large|limit/i.test(message)) {
        log(`webhook: body refused over the ${ingestPayloadLimit}-byte cap`, "warn");
        res.status(413).json({ ok: false, error: "the request body is larger than this endpoint accepts" });
        return;
      }
      res.status(400).json({ ok: false, error: isJson ? "the body is not valid JSON" : "the body is not readable form fields" });
    };
    try {
      parser(req, res, (error?: unknown) => { if (error) return refuse(error); next(); });
    } catch (error) {
      // A recursion bomb (20 000 nested arrays) makes JSON.parse throw
      // RangeError synchronously, before the callback — and an uncaught throw
      // here would reach the generic error handler, which answers 500 AND
      // writes a server_error audit row. A caller must not be able to buy
      // audit-log growth with one line of JSON, so this surface answers it
      // itself and stores nothing.
      refuse(error);
    }
  };
  app.post(`${WEBHOOK_PATH_PREFIX}:org_key`, parseIngestBody, async (req, res) => {
    const reply = await ingestWebhook(
      { repo, ctx, limiter: webhookLimiter },
      {
        orgKey: String(req.params.org_key ?? ""),
        body: req.body,
        // Declared bytes when the client stated them; otherwise a guarded
        // re-serialisation. The guard matters: a 20 000-level-nested array
        // parses fine and then overflows JSON.stringify's stack, and an
        // uncaught throw here would answer 500 and write an audit row per
        // request — a cheap way for a stranger to grow the audit log.
        payloadBytes: declaredBytes(req),
        ip: req.ip ?? "",
      }
    );
    // No session, no cache: the answer belongs to this one call, and a shared
    // proxy must not be able to serve a stale 429 or a replayed ref_number.
    setNoStore(res);
    if (reply.retryAfterSeconds) res.setHeader("Retry-After", String(reply.retryAfterSeconds));
    res.status(reply.status).json(reply.body);
  });
  app.get(`${WEBHOOK_PATH_PREFIX}:org_key`, (_req, res) => {
    // A key in a URL is a credential: never echo it back, and never confirm
    // whether it is valid — GET is simply not what this endpoint is.
    setNoStore(res);
    res.status(405).setHeader("Allow", "POST").json({ ok: false, error: "use POST" });
  });

  /** Command-palette search API (v4). Realm-scoped like every other list. */
  app.get("/api/search", requireLogin, (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json({ applicants: [], contacts: [], knowledge: [] });
    const orgId = organizationId(req);
    const arsRepo = new ArsRepo(repo);
    const ql = q.toLowerCase();
    const contacts = arsRepo.listContacts(orgId, { q, limit: 5 }).map((ct) => ({
      id: ct.id, email: ct.email, name: ct.full_name, category: ct.category, href: `/contacts/${ct.id}`,
    }));
    const staffDept = req.staff!.role === "admin" ? undefined : ((req.staff as unknown as { department_id?: number | null }).department_id ?? null);
    const knowledge = arsRepo.listKnowledgeDocs(orgId, staffDept)
      .filter((d) => d.active === 1 && (d.title.toLowerCase().includes(ql) || d.content_text.toLowerCase().includes(ql)))
      .slice(0, 5)
      .map((d) => ({ id: d.id, title: d.title, category: d.category, href: `/knowledge/${d.id}/versions` }));
    res.json({
      applicants: repo.searchApplicants({ q, limit: 8, demo: req.staff!.demo, caseTypes: repo.caseScopeFor(req.staff!) }).map((a) => ({
        id: a.id,
        ref_number: a.ref_number,
        name: a.full_name ?? "",
        email: a.email_address,
        lifecycle: a.lifecycle,
        avatar: avatar(a.full_name ?? a.ref_number, 26),
      })),
      contacts,
      knowledge,
    });
  });

  // Mount full ARS feature suite routes (scheduled emails, follow-ups,
  // departments, routing, contacts, bulk campaigns, KB, workflows, analytics,
  // compliance/ODPC, optional education pack, integrations, status, notifications,
  // help/support tickets, saved mail views, sender history, REST API v1).
  mountArsRoutes(app, { repo, buildCtx: c, organizationId });

  // Branded 404 instead of Express's raw "Cannot GET …" page.
  app.use((req, res) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ ok: false, error: "not found" });
    }
    res.status(404).send(layout({
      title: "Page not found",
      institution: instName(req),
      publicPage: !req.staff,
      user: req.staff,
      unread: req.staff ? repo.unreadCount(req.staff.id, req.staff.demo, repo.caseScopeFor(req.staff)) : undefined,
      csrf: req.staff ? req.csrfToken : undefined,
      content: `<div class="card" style="max-width:520px;margin:60px auto;text-align:center">
        <h1>Page not found</h1>
        <p class="sub">That address does not exist${req.staff ? " in the console" : ""}.</p>
        <p><a class="btn" href="${req.staff ? "/" : "/login"}">${req.staff ? "← Back to the Overview" : "← Back to sign in"}</a></p>
      </div>`,
    }));
  });

  // Last-resort error handler: log the detail, show a calm page — never a stack trace.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: unknown) => {
    log(`unhandled error on ${req.method} ${redactIngestKey(req.path)}: ${(err as Error)?.stack ?? err}`, "error");
    // Persist only a minimal, tenant-attributable incident marker. The full
    // stack/message stays in the process log and is never copied into the
    // shared tenant audit surface where it could contain secrets or PII.
    try {
      const errorName = err instanceof Error ? err.name : "UnknownError";
      repo.audit(null, req.staff?.username ?? "system", "server_error", `${req.method} ${redactIngestKey(req.path)} — ${errorName}`);
    } catch { /* the console log above remains authoritative if the DB is down */ }
    if (res.headersSent) return;
    if (req.path.startsWith("/api/")) {
      return res.status(500).json({ ok: false, error: "internal error" });
    }
    res.status(500).send(layout({
      title: "Something went wrong",
      institution: instName(req),
      publicPage: !req.staff,
      user: req.staff,
      content: `<div class="card" style="max-width:520px;margin:60px auto;text-align:center">
        <h1>Something went wrong</h1>
        <p class="sub">The error has been logged. Try again — if it persists, tell your system administrator.</p>
        <p><a class="btn" href="/">← Back to the start</a></p>
      </div>`,
    }));
  });

  guardAsyncRoutes(app);
  return app;
}

type AnyHandler = (req: never, res: never, next: never) => unknown;
interface RouteEntry { handle: AnyHandler }
interface RouterLayer { route?: { stack: RouteEntry[] }; handle?: AnyHandler }

/**
 * Express 4 never forwards a REJECTED PROMISE from an `async` handler to the
 * error middleware: the request simply hangs until the client gives up (a
 * three-minute spinner for a one-line SQL mistake, and no log line). Wrapping
 * every registered async handler turns any throw into a normal error response
 * — the last-resort handler above still decides what the user sees.
 */
export function guardAsyncRoutes(app: Express): void {
  const router = (app as unknown as { _router?: { stack?: RouterLayer[] } })._router;
  const wrap = (handle: AnyHandler): AnyHandler =>
    ((req, res, next) => { Promise.resolve(handle(req, res, next)).catch(next); }) as AnyHandler;
  for (const layer of router?.stack ?? []) {
    if (layer.route) {
      for (const entry of layer.route.stack) {
        if (entry.handle?.constructor?.name === "AsyncFunction") entry.handle = wrap(entry.handle);
      }
      continue;
    }
    // Plain middleware (app.use) — error handlers take four arguments and must
    // stay untouched, or Express stops recognising them as error handlers.
    if (layer.handle?.constructor?.name === "AsyncFunction" && layer.handle.length <= 3) layer.handle = wrap(layer.handle);
  }
}

/** Escalation sweep (feature 29) — runs on an interval in serve mode. */
export function runEscalationSweep(repo: Repo, escalationHours: number): number {
  // The Settings window is what selects the cases — it used to be read, printed
  // into the audit line and then ignored, so every value behaved like 0.
  // Callers pass it through envInt, so a corrupt value arrives as the documented
  // default, and 0 keeps the older “past its own SLA clock” rule.
  const overdue = repo.overdueCases(escalationHours);
  const mode = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  const billing = mode === "off" ? null : new BillingRepository(repo.db);
  const now = new Date();
  let n = 0;
  for (const a of overdue) {
    // The escalation window is CUSTOMER-owned: every case is judged against
    // its own organization's hours, and the caller's value is the fallback for
    // an organization that never set one.
    const orgHours = envInt(repo.getOrganizationSetting(a.organization_id ?? 1, "escalation_hours", String(escalationHours)), escalationHours);
    if (billing) {
      const tenantId = a.organization_id ?? 1;
      const entitlement = billingAccess(billing.get(tenantId), now);
      if (entitlement.decision !== "full_access") {
        if (mode === "enforce") {
          repo.audit(a.id, "system", "billing_escalation_blocked", `escalation skipped by billing enforcement (${entitlement.reason})`);
          continue;
        }
        log(`billing_escalation_observed organizationId=${tenantId}`, "info");
      }
    }
    repo.escalate(a.id);
    repo.notify("escalation", `Case ${a.ref_number} has exceeded its response target.`, a.id);
    repo.audit(a.id, "system", "escalated", orgHours > 0 ? `unhandled for over ${orgHours} h (escalation window)` : "exceeded response target");
    n++;
    log(`escalation: ${a.ref_number} exceeded response target → urgent`, "warn");
  }
  return n;
}
