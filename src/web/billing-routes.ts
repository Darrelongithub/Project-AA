import type { Express, Request, Response } from "express";
import { mountTopupRoutes, topupHistory } from "./credit-usage";
import { BillingRepository } from "../db/billing";
import type { Repo } from "../db/repo";
import { billingAccess, billingEnforcementMode, isPreTrialBrowsing } from "../billing/policy";
import { PLAN_LIMIT_LABELS, PLAN_PRICE_LABEL, PLAN_PRICE_MONTHLY_LABEL, SUBSCRIPTION_PLAN, USD155_TAX_DISCLOSURE_TEXT, cardVerificationLabel, discountedMonthlyAmountMinor, formatPlanLimit, minorAmountLabel, monthlyChargeForTerms, planUsageState, type MonthlyTermsCharge, type PlanLimitKey } from "../billing/plans";
import { getPlanUsage } from "../billing/usage";
import { configuredProcessingAllowanceTerms, processingUsage } from "../billing/processing";
import { usageMonth } from "../billing/credit-terms";
import { billingConsentText, beginBillingCheckout, handlePaystackWebhook, verifyAndProcessCheckout } from "../billing/service";
import { PaystackError } from "../billing/paystack";
import express from "express";
import { csrfCheck, requireLogin, requireRole } from "./auth";
import { log } from "../util/log";
import { layout, fmtDate, icon } from "./views";
import { organizationName, organizationTheme } from "../branding";

const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[ch]!));

function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
}

function monthlyTermsForBillingRow(
  row: { consent_version: string | null; status: string; monthly_amount_minor?: number | null; monthly_currency?: string | null },
  discountPercent?: number | null,
): MonthlyTermsCharge | null {
  // The agreed-charge snapshot wins over terms-derived list pricing: it is
  // the amount this workspace actually consented to (operator discount
  // included) and the amount renewals will charge.
  if (Number.isSafeInteger(row.monthly_amount_minor)
    && (row.monthly_currency === "USD" || row.monthly_currency === "KES")) {
    return { amountMinor: row.monthly_amount_minor as number, currency: row.monthly_currency };
  }
  if (row.consent_version) {
    try {
      return monthlyChargeForTerms(row.consent_version);
    } catch {
      // Unknown terms fail closed: never render a current USD price for an
      // unrecognized persisted consent version.
      return null;
    }
  }
  // A fresh card-required row has not consented yet; its first checkout uses
  // the current plan (with any operator discount for this workspace).
  // Other missing-version records have no safe price claim.
  return row.status === "card_required"
    ? { amountMinor: discountedMonthlyAmountMinor(SUBSCRIPTION_PLAN.monthlyPriceMinor, discountPercent), currency: SUBSCRIPTION_PLAN.currency }
    : null;
}

export function mountBillingRoutes(app: Express, repo: Repo): void {
  const billing = new BillingRepository(repo.db);
  const mode = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  const organizationId = (req: Request): number => req.staff?.organization_id ?? 1;
  const render = (req: Request, title: string, content: string): string => {
    const user = req.staff;
    const id = organizationId(req);
    const organization = repo.getOrganization(id);
    return layout({
      title,
      content,
      user,
      unread: user ? repo.unreadCount(user.id, user.demo, repo.caseScopeFor(user)) : 0,
      active: "billing",
      csrf: req.csrfToken,
      theme: req.theme,
      institution: organizationName(repo, id),
      brand: organization ? {
        ...organizationTheme(repo, id),
        logo: organization.logo,
        // Per-organization brand copy (empty when this workspace has none).
        tagline: repo.getOrganizationSetting(id, "splash_tagline", ""),
      } : undefined,
      organizations: user?.role === "admin" && user.can_switch_org ? repo.listOrganizations().map((item) => ({ id: item.id, name: organizationName(repo, item.id) })) : [],
      activeOrganizationId: id,
    });
  };

  mountTopupRoutes(app, repo);
  app.post("/billing/card-setup", requireRole("admin"), csrfCheck, async (req, res) => {
    noStore(res);
    try {
      const checkoutUrl = await beginBillingCheckout({
        repo,
        organizationId: organizationId(req),
        purpose: "card_setup",
        email: String(req.body?.billing_email ?? ""),
        consented: req.body?.billing_consent === "on",
      });
      res.redirect(303, checkoutUrl);
    } catch (error) {
      const message = error instanceof PaystackError && error.code === "invalid_email" ? "Enter a valid billing email." :
        error instanceof PaystackError && error.code === "consent_required" ? "Please confirm the recurring billing terms before adding a card." :
        "Card setup could not be started. Check billing configuration or try again later.";
      res.status(400).type("html").send(render(req, "Billing", `<section class="card"><h1>Billing action unavailable</h1><p>${escapeHtml(message)}</p><a class="btn ghost" href="/billing">Return to Billing</a></section>`));
    }
  });

  app.post("/billing/retry", requireRole("admin"), csrfCheck, async (req, res) => {
    noStore(res);
    try {
      const checkoutUrl = await beginBillingCheckout({
        repo,
        organizationId: organizationId(req),
        purpose: "manual_recovery",
        email: String(req.body?.billing_email ?? ""),
        consented: req.body?.billing_consent === "on",
      });
      res.redirect(303, checkoutUrl);
    } catch (error) {
      const message = error instanceof PaystackError && error.code === "invalid_email" ? "Enter a valid billing email." :
        "Recovery payment could not be started. Check billing configuration or try again later.";
      res.status(400).type("html").send(render(req, "Billing", `<section class="card"><h1>Billing action unavailable</h1><p>${escapeHtml(message)}</p><a class="btn ghost" href="/billing">Return to Billing</a></section>`));
    }
  });

  app.get("/billing/paystack/callback", requireLogin, async (req, res) => {
    noStore(res);
    const reference = typeof req.query.reference === "string" ? req.query.reference : "";
    const attempt = reference ? billing.getCheckoutAttempt("paystack", reference) : null;
    if (!attempt || attempt.organization_id !== organizationId(req) || req.staff?.role !== "admin") return res.status(404).send("Checkout not found.");
    try {
      const result = await verifyAndProcessCheckout(repo, reference);
      const notice = result.outcome === "trial_started" ? "trial-started" :
        result.outcome === "payment_applied" || (result.outcome === "already_processed" && attempt.purpose === "manual_recovery") ? "payment-confirmed" :
        result.outcome === "card_updated" ? "card-updated" :
        result.outcome === "card_not_reusable" ? "card-not-reusable" : "payment-pending";
      res.redirect(303, `/billing?notice=${notice}`);
    } catch (error) {
      log(`billing_checkout_verification_failed organizationId=${organizationId(req)} code=${error instanceof PaystackError ? error.code : "internal"}`, "error");
      res.redirect(303, "/billing?notice=verification-pending");
    }
  });

  const rawWebhookBody = express.raw({ type: "application/json", limit: "128kb" });
  app.post("/billing/paystack/webhook", (req, res, next) => {
    if (process.env.RESTORE_DRILL === "1") {
      res.status(503).json({ ok: false, error: "restore_drill" });
      return;
    }
    noStore(res);
    rawWebhookBody(req, res, (err: unknown) => {
      if (!err) return next();
      const status = typeof err === "object" && err !== null && "status" in err ? Number((err as { status?: unknown }).status) : 400;
      const type = typeof err === "object" && err !== null && "type" in err ? String((err as { type?: unknown }).type) : "";
      if (status === 413 || type === "entity.too.large") return res.status(413).send("Webhook payload too large.");
      return res.status(400).send("Invalid webhook payload.");
    });
  }, async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return res.status(415).send("Expected JSON webhook.");
    try {
      const result = await handlePaystackWebhook(repo, req.body, req.get("x-paystack-signature"));
      res.status(200).json({ received: true, duplicate: result.duplicate });
    } catch (error) {
      const code = error instanceof PaystackError ? error.code : "processing_failed";
      if (code === "invalid_signature") return res.status(401).send("Invalid signature.");
      log(`billing_webhook_failed code=${code}`, "error");
      res.status(500).send("Webhook processing will be retried.");
    }
  });

  app.use((req, res, next) => {
    if (!req.staff || mode === "off") return next();
    const rawPath = req.path.toLowerCase();
    const path = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    const exempt = path === "/billing" || path.startsWith("/billing/") ||
      path === "/admin/billing" || path === "/logout" || path === "/theme" ||
      path === "/healthz" || path === "/login" || path === "/reset-password" ||
      path.startsWith("/export/") || path === "/org/switch" || path.startsWith("/api/v1/ingest/") ||
      path === "/assets/logo" || path === "/assets/logo-white" ||
      path === "/assets/favicon" || path === "/assets/fonts/manrope.woff2" ||
      path === "/assets/fonts/geist.woff2" || path === "/assets/fonts/geist-mono.woff2";
    if (exempt) return next();
    let row;
    try {
      row = billing.get(organizationId(req)) ?? billing.ensure(organizationId(req));
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      log(`billing_access_check_failed organizationId=${organizationId(req)} error=${errorName}`, "error");
      if (mode === "enforce") {
        noStore(res);
        return res.status(503).send("Billing status is temporarily unavailable. Please retry from Billing.");
      }
      return next();
    }
    const access = billingAccess(row, new Date());
    if (mode === "observe") {
      if (access.decision !== "full_access") log(`billing_access_observed organizationId=${organizationId(req)}`);
      return next();
    }
    if (access.decision === "full_access") return next();
    // Pre-trial browsing: until the user chooses to start their free trial
    // (card verification), they may look around their own workspace
    // read-only. State-changing requests stay gated below, and processing
    // paths still require full_access — browsing starts no trial clock and
    // grants no entitlement to sync/send.
    if (isPreTrialBrowsing(access, row) && (req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/")) return next();
    noStore(res);
    const wantsHtml = !path.startsWith("/api/") && req.accepts(["html", "json"]) === "html";
    if (req.staff.role !== "admin") {
      if (wantsHtml) return res.redirect(303, "/billing");
      return res.status(403).json({ error: "workspace_access_limited", message: "Workspace access is limited. Contact your administrator." });
    }
    if (wantsHtml) return res.redirect(303, "/billing");
    return res.status(402).json({ error: "billing_required", reason: access.reason, billingUrl: "/billing" });
  });

  app.get("/billing", requireLogin, (req, res) => {
    if (req.staff?.role !== "admin") {
      noStore(res);
      const content = `<div class="billing-page"><section class="card billing-admin-only" role="status">
        <span class="badge b-gray">Administrator access</span>
        <h1>Ask your workspace administrator</h1>
        <p class="muted">Billing and workspace access are managed by an administrator. Please contact them for help.</p>
        <a class="btn ghost" href="/">Return to your workspace</a>
      </section></div><style>.billing-page{max-width:760px}.billing-admin-only{padding:clamp(24px,5vw,48px)}.billing-admin-only h1{margin:18px 0 8px}.billing-admin-only p{margin:0 0 22px;max-width:52ch;line-height:1.6}</style>`;
      return res.status(403).type("html").send(render(req, "Administrator access required", content));
    }
    const row = billing.get(organizationId(req)) ?? billing.ensure(organizationId(req));
    const discountPercent = billing.getOrganizationDiscountPercent(organizationId(req));
    const monthlyTerms = monthlyTermsForBillingRow(row, discountPercent);
    const monthlyAmountLabel = monthlyTerms ? minorAmountLabel(monthlyTerms.currency, monthlyTerms.amountMinor) : null;
    const monthlyPriceLabel = monthlyAmountLabel ? `${monthlyAmountLabel} / month` : "Billing terms unavailable";
    const isUsd155Context = monthlyTerms?.currency === SUBSCRIPTION_PLAN.currency &&
      monthlyTerms.amountMinor === SUBSCRIPTION_PLAN.monthlyPriceMinor;
    const usd155DisclosureHtml = isUsd155Context
      ? `<p class="small muted billing-tax-disclosure">${escapeHtml(USD155_TAX_DISCLOSURE_TEXT)}</p>`
      : "";
    const isAdmin = req.staff?.role === "admin";
    const payments = isAdmin ? billing.listPayments(organizationId(req)) : [];
    const latestSetupPayment = payments.find((payment) => payment.kind === "card_setup");
    const refundStatus = String(latestSetupPayment?.refund_status ?? "");
    // Verification/refund copy must name the currency that setup attempt charged
    // (grandfathered KES attempts: "KES 3"; new USD attempts: "USD 2").
    const setupCurrency = String(latestSetupPayment?.currency ?? SUBSCRIPTION_PLAN.currency);
    const setupVerificationLabel = cardVerificationLabel(setupCurrency);
    noStore(res);
    const statusClass: Record<string, string> = {
      active: "b-green", trialing: "b-purple", payment_pending: "b-orange",
      payment_failed: "b-red", card_required: "b-gray", cancel_at_period_end: "b-orange",
      canceled: "b-gray", expired: "b-gray",
    };
    const statusLabel = row.status.replaceAll("_", " ");
    const now = new Date();
    const access = billingAccess(row, now);
    const browsing = isPreTrialBrowsing(access, row);
    const planUsage = getPlanUsage(repo.db, organizationId(req), now);
    const usageKeys: PlanLimitKey[] = ["staff", "mailboxConnections", "monthlyCases", "storageBytes", "monthlyAiCalls"];
    const usageRows = usageKeys.map((key) => {
      const used = planUsage.used[key];
      const limit = planUsage.limits[key];
      const state = planUsageState(key, used);
      const usedLabel = key === "storageBytes"
        ? (used >= 1_073_741_824 ? `${(used / 1_073_741_824).toFixed(2)} GiB` : `${(used / 1_048_576).toFixed(1)} MiB`)
        : String(used);
      const warning = state === "approaching" ? `<span class="badge b-orange">Approaching limit</span>`
        : state === "exhausted" ? `<span class="badge b-red">Limit reached</span>` : "";
      const aiPrepaid = key === "monthlyAiCalls" && limit === 0;
      const usageText = aiPrepaid ? `${usedLabel} requests recorded · 0 included AI calls · prepaid credits only`
        : `${escapeHtml(usedLabel)} / ${escapeHtml(formatPlanLimit(key))}${key === "monthlyCases" ? " this month" : ""}`;
      return `<div class="plan-usage-row"><div><b>${escapeHtml(PLAN_LIMIT_LABELS[key])}</b><span>${usageText}</span>${aiPrepaid ? "" : warning}</div><progress aria-label="${escapeHtml(PLAN_LIMIT_LABELS[key])}" max="${aiPrepaid ? 1 : limit}" value="${aiPrepaid ? 0 : Math.min(used, limit)}"></progress></div>`;
    }).join("");
    const processingTerms = configuredProcessingAllowanceTerms();
    const processing = processingTerms ? processingUsage(repo.db, organizationId(req), now) : null;
    const processingRows = processingTerms && processing ? [
      { label: "Processed emails this month", used: processing.messages, limit: processingTerms.monthlyMessages },
      { label: "Attachments this month", used: processing.attachments, limit: processingTerms.monthlyAttachments },
    ].map((meter) => {
      const warning = meter.used >= meter.limit ? `<span class="badge b-red">Hard limit reached</span>`
        : meter.used >= Math.ceil(meter.limit * 0.8) ? `<span class="badge b-orange">80% warning</span>` : "";
      return `<div class="plan-usage-row"><div><b>${meter.label}</b><span>${meter.used} / ${meter.limit} · resets ${usageMonth(now, 1).slice(0, 10)} 00:00 UTC</span>${warning}</div><progress aria-label="${meter.label}" max="${meter.limit}" value="${Math.min(meter.used, meter.limit)}"></progress></div>`;
    }).join("") : "";
    const usagePanel = `<section class="card plan-usage"><div class="card-head"><h2>Plan usage</h2><span class="badge b-gray">${escapeHtml(SUBSCRIPTION_PLAN.code)}</span></div><div class="billing-card-body"><p class="small muted">Owner-approved workspace allowances; they are limits, not a measured capacity claim. Counts are tenant-scoped. AI requests require prepaid credits; none are included.</p>${usageRows}${processingRows}<p class="small muted">Monthly usage resets at 00:00 UTC on the first of each calendar month, not on renewal. <a href="/ai-usage">AI usage and prepaid credits</a> · automatic overage is off.</p>${topupHistory(repo, organizationId(req))}</div></section>`;
    const trialEnd = fmtDate(row.trial_ends_at);
    const paidThrough = fmtDate(row.current_period_end);
    const canCancel = isAdmin && !row.cancel_at_period_end && ["trialing", "payment_pending", "active", "payment_failed"].includes(row.status);
    const cancel = canCancel
      ? `<form method="post" action="/billing/cancel" class="billing-inline-form" onsubmit="return confirm('Cancel future renewals? Your current trial or paid access will remain until its end date.')"><input type="hidden" name="_csrf" value="${escapeHtml(req.csrfToken)}"><button class="btn ghost danger" type="submit">Cancel future renewal</button></form>`
      : row.cancel_at_period_end
        ? `<p class="small muted">${access.decision === "full_access" ? "Future renewal cancellation is scheduled. Your current access remains valid through its end date." : "Future renewals are canceled and the previous billing period has ended."}</p>`
        : "";
    const card = row.card_auth_reusable && row.card_brand && row.card_last4
      ? `${escapeHtml(row.card_brand)} ending in <span class="mono">${escapeHtml(row.card_last4)}</span>`
      : "No reusable card on file";
    const noticeMessages: Record<string, { text: string; kind: string }> = {
      "trial-started": { text: `Your 7-day free trial is active. The ${setupVerificationLabel} card-verification refund has been requested.`, kind: "success" },
      "card-updated": { text: `Your reusable card details were updated. The ${setupVerificationLabel} verification refund has been requested.`, kind: "success" },
      "card-not-reusable": { text: `This card cannot be used for monthly automatic renewals. Its ${setupVerificationLabel} verification transaction is being refunded. Try another card.`, kind: "warning" },
      "payment-confirmed": { text: "Payment confirmed by Paystack. The verified billing period and receipt reference are shown in Payment history below.", kind: "success" },
      "payment-pending": { text: "Payment is still processing. No receipt or additional access is recorded until Paystack verifies it.", kind: "warning" },
      "payment-failed": { text: "Payment failed. No new paid period was added; use Restore access below to retry securely.", kind: "warning" },
      "cancelled": { text: "Future renewal cancellation is confirmed. Current trial or paid access continues only through its displayed end date.", kind: "success" },
      "verification-pending": { text: "We could not confirm checkout yet. Billing status remains unchanged until verified.", kind: "warning" },
    };
    const baseNotice = noticeMessages[String(req.query.notice ?? "")];
    const refundMessages: Record<string, string> = {
      required: `The ${setupVerificationLabel} refund request is queued for retry.`,
      pending: `The ${setupVerificationLabel} refund is being processed; your bank may take several days to show it.`,
      needs_attention: `The ${setupVerificationLabel} refund needs support attention. Please contact the workspace administrator.`,
      failed: `The ${setupVerificationLabel} refund was not completed. Please contact the workspace administrator.`,
      processed: `The ${setupVerificationLabel} refund was processed; your bank may take several days to show the credit.`,
    };
    const notice = baseNotice && ["trial-started", "card-updated", "card-not-reusable"].includes(String(req.query.notice ?? ""))
      ? { ...baseNotice, text: `${baseNotice.text} ${refundMessages[refundStatus] ?? "Refund status is awaiting provider confirmation."}` }
      : baseNotice;
    const noticeHtml = notice ? `<div class="flash billing-flash ${notice.kind === "success" ? "billing-flash-success" : "billing-flash-warning"}" role="status">${escapeHtml(notice.text)}</div>` : "";
    const emailValue = escapeHtml(row.billing_email || "");
    const startingTrial = row.status === "card_required" && !row.trial_started_at;
    const consent = escapeHtml(billingConsentText(
      "card_setup", startingTrial, SUBSCRIPTION_PLAN.currency,
      monthlyTerms?.currency === SUBSCRIPTION_PLAN.currency && monthlyAmountLabel ? monthlyAmountLabel : undefined,
    ));
    const cardButtonLabel = startingTrial
      ? "Add card and start 7-day trial"
      : row.card_auth_reusable
        ? "Verify and update card"
        : "Verify and save reusable card";
    const browsingPanel = browsing ? `<section class="card billing-form-card" role="status">
      <div class="card-head"><h2>You're browsing — no trial has started</h2></div>
      <div class="billing-card-body">
        <p class="muted">Look around the workspace at your own pace: nothing is being processed, sent, or charged, and your 7-day free trial does not start until you verify a card below. When you're ready, add your card to start the trial — that's the moment the clock begins.</p>
        <p><a class="btn ghost" href="/">Continue browsing the workspace</a></p>
      </div>
    </section>` : "";
    const cardForm = isAdmin ? `<section class="card billing-form-card">
      <div class="card-head"><h2>${row.card_auth_reusable ? "Update payment card" : "Add a card"}</h2></div>
      <div class="billing-card-body">
        <p class="muted">Card entry and 3-D Secure verification happen on Paystack's hosted checkout. Project AA never receives or stores the card number or CVV.</p>
        <div class="billing-callout"><b>${escapeHtml(cardVerificationLabel(SUBSCRIPTION_PLAN.currency))} card verification</b><span>Paystack will process a ${escapeHtml(cardVerificationLabel(SUBSCRIPTION_PLAN.currency))} verification transaction. We request a refund as soon as the transaction is confirmed; your bank may take several days to show the credit. This is not a subscription fee.</span></div>
        <form method="post" action="/billing/card-setup" class="billing-form">
          <input type="hidden" name="_csrf" value="${escapeHtml(req.csrfToken)}">
          <label>Billing email<input type="email" name="billing_email" required maxlength="254" autocomplete="email" value="${emailValue}"></label>
          <label class="billing-consent"><input type="checkbox" name="billing_consent" required><span>${consent}</span></label>
          <button class="btn" type="submit">${icon("card", 15)} ${cardButtonLabel}</button>
        </form>
      </div>
    </section>` : "";
    const canRetry = isAdmin && !row.cancel_at_period_end && row.status === "payment_failed" && access.decision !== "full_access";
    const retryForm = canRetry ? `<section class="card billing-form-card">
      <div class="card-head"><h2>Restore access</h2></div>
      <div class="billing-card-body">
        <p>Pay ${escapeHtml(monthlyAmountLabel ?? PLAN_PRICE_LABEL)} now for one month of access. Only provider-verified payment restores product access. Monthly renewals remain scheduled at ${escapeHtml(monthlyAmountLabel ?? PLAN_PRICE_LABEL)} until canceled.</p>
        <form method="post" action="/billing/retry" class="billing-form">
          <input type="hidden" name="_csrf" value="${escapeHtml(req.csrfToken)}">
          <label>Billing email<input type="email" name="billing_email" required maxlength="254" autocomplete="email" value="${emailValue}"></label>
          <label class="billing-consent"><input type="checkbox" name="billing_consent" required><span>${escapeHtml(billingConsentText("manual_recovery", false, monthlyTerms?.currency ?? SUBSCRIPTION_PLAN.currency, monthlyAmountLabel ?? undefined))}</span></label>
          <button class="btn" type="submit">${icon("card", 15)} Pay ${escapeHtml(monthlyAmountLabel ?? PLAN_PRICE_LABEL)} securely</button>
        </form>
      </div>
    </section>` : "";
    const history = payments.length ? payments.map((payment) => {
      const amount = Number(payment.amount_minor);
      // Each receipt is labelled with its OWN stored currency — rows are never
      // summed or netted across KES/USD (mixed-currency safe by construction).
      const paymentCurrency = String(payment.currency ?? "");
      const amountLabel = Number.isFinite(amount) && paymentCurrency ? minorAmountLabel(paymentCurrency, amount) : "—";
      const refundLabel = payment.refund_status ? String(payment.refund_status).replaceAll("_", " ") : "";
      const refundClass = payment.refund_status === "processed" ? "b-green" : payment.refund_status === "failed" || payment.refund_status === "needs_attention" ? "b-red" : "b-orange";
      const refundBadgeLabel = payment.kind === "card_setup" && paymentCurrency
        ? `${cardVerificationLabel(paymentCurrency)} refund`
        : "verification refund";
      return `<tr><td class="nowrap">${escapeHtml(fmtDate(String(payment.created_at ?? "")))}</td><td>${escapeHtml(String(payment.kind ?? "").replaceAll("_", " "))}</td><td class="nowrap">${escapeHtml(amountLabel)}</td><td><span class="badge ${payment.status === "paid" || payment.status === "refunded" ? "b-green" : payment.status === "failed" ? "b-red" : "b-orange"}">${escapeHtml(payment.status)}</span>${refundLabel ? `<div class="billing-refund-state"><span class="badge ${refundClass}">${escapeHtml(refundBadgeLabel)} · ${escapeHtml(refundLabel)}</span></div>` : ""}</td><td class="mono billing-reference">${escapeHtml(payment.provider_reference)}</td></tr>`;
    }).join("") : `<tr><td colspan="5" class="muted">No payment history yet.</td></tr>`;
    const paymentHistory = isAdmin ? `<section class="card nopad billing-history">
      <div class="card-head"><h2>Payment history</h2><span class="small muted">Latest ${payments.length} record${payments.length === 1 ? "" : "s"}</span></div>
      <div class="billing-table-scroll"><table><thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Status</th><th>Reference</th></tr></thead><tbody>${history}</tbody></table></div>
    </section>` : "";
    const accessText = access.decision === "full_access"
      ? "Workspace access is active"
      : browsing
        ? "You're browsing — your free trial hasn't started"
        : access.reason === "entitlement_revoked"
          ? "Workspace access is restricted; operator review is required"
          : "Billing recovery is available; workspace access is restricted";
    const paidActive = access.decision === "full_access" && access.reason === "paid_period_active";
    const trialActive = access.decision === "full_access" && access.reason === "trial_active";
    const nextPayment = access.reason === "entitlement_revoked"
      ? 'Entitlement revoked · <a href="mailto:darrelochimi@gmail.com">contact support</a>'
      : row.cancel_at_period_end
        ? "No future renewal scheduled"
        : trialActive
          ? monthlyAmountLabel
            ? `First charge: ${escapeHtml(monthlyAmountLabel)} on ${escapeHtml(trialEnd)} unless you cancel before then`
            : 'Billing terms unavailable · <a href="mailto:darrelochimi@gmail.com">contact support</a>'
          : paidActive && !row.card_auth_reusable
            ? `Paid through ${escapeHtml(paidThrough)} · add a reusable card before the next charge`
            : paidActive
              ? monthlyAmountLabel
                ? `Next ${escapeHtml(monthlyAmountLabel)} charge is due ${escapeHtml(paidThrough)} unless you cancel before renewal`
                : 'Billing terms unavailable · <a href="mailto:darrelochimi@gmail.com">contact support</a>'
              : row.status === "payment_failed"
                ? "Payment failed · resolve billing to restore access"
                : "No subscription payment is currently verified";
    const content = `<div class="billing-page">
      <div class="billing-heading"><div><div class="eyebrow">WORKSPACE SETTINGS</div><h1>Billing</h1><p class="sub">Plan, payment method and access recovery for this workspace.</p></div><span class="badge ${statusClass[row.status] ?? "b-gray"}">${escapeHtml(statusLabel)}</span></div>
      ${noticeHtml}
      <section class="card billing-summary">
        <div class="card-head"><h2>Subscription overview</h2><span class="badge ${access.decision === "full_access" ? "b-green" : "b-orange"}">${escapeHtml(accessText)}</span></div>
        <div class="billing-card-body">
          <div class="billing-summary-grid">
            <div class="billing-plan-price"><span>Plan</span><b>${escapeHtml(monthlyPriceLabel)}</b>${usd155DisclosureHtml}${monthlyTerms?.currency === SUBSCRIPTION_PLAN.currency && monthlyTerms.amountMinor < SUBSCRIPTION_PLAN.monthlyPriceMinor ? `<span class="small muted billing-discount-note">Operator discount applied — list price ${escapeHtml(PLAN_PRICE_MONTHLY_LABEL)}. You will not be charged more than the total you approve at checkout.</span>` : ""}</div>
            <div><span>Trial ends</span><b>${escapeHtml(trialEnd)}</b></div>
            <div><span>Paid through</span><b>${escapeHtml(paidThrough)}</b></div>
            <div><span>Next billing</span><b>${nextPayment}</b></div>
            <div><span>Payment method</span><b>${isAdmin ? card : "Visible to workspace administrators"}</b></div>
            ${isAdmin ? `<div><span>Billing email</span><b>${escapeHtml(row.billing_email || "Not set")}</b></div>` : ""}
          </div>
          ${isAdmin && row.last_failure_code ? `<p class="billing-error"><b>Last payment issue:</b> ${escapeHtml(row.last_failure_code)}</p>` : ""}
          ${cancel}
          <p class="small muted billing-retention">After access expires, administrators retain billing/recovery access and can download a full tenant export (cases, stored original attachments, configuration and billing history). Operational case pages, syncing, automation and configuration edits remain locked. Exported data is retained under the workspace retention policy.</p>
          <p class="small"><a class="btn small ghost" href="/export/workspace.json">Download full workspace data</a> <a href="/export/applicants.csv">Applicants CSV</a> · <a href="/export/queue.csv">Queue CSV</a> · <a href="/export/audit.csv">Audit CSV</a></p>
          <p class="small muted" style="margin:12px 0 0">Support: <a href="mailto:darrelochimi@gmail.com">darrelochimi@gmail.com</a></p>
        </div>
      </section>
      ${usagePanel}${browsingPanel}${cardForm}${retryForm}${paymentHistory}
    </div>
    <style>
      .billing-page{max-width:1120px}.billing-heading{display:flex;align-items:center;justify-content:space-between;gap:20px;margin:0 0 22px}.billing-heading h1{margin:4px 0}.billing-heading .sub{margin:0;color:var(--muted)}.billing-heading .eyebrow{font-size:10px;font-weight:800;letter-spacing:.12em;color:var(--muted)}
      .billing-card-body{padding:20px 24px 24px}.billing-summary .billing-card-body{padding-top:12px}.billing-summary-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 28px}.billing-summary-grid>div{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:12px 0;border-bottom:1px solid var(--line2)}.billing-summary-grid span{color:var(--muted);font-size:13px}.billing-summary-grid b{text-align:right;font-size:13px}.billing-summary-grid>.billing-plan-price{display:grid;grid-template-columns:1fr auto;gap:5px 12px;align-items:baseline}.billing-plan-price .billing-tax-disclosure{grid-column:1/-1;margin:0;text-align:left;line-height:1.55}.billing-retention{margin:18px 0 0}.billing-error{color:var(--red)}.plan-usage .billing-card-body{padding-top:12px}.plan-usage-row{display:grid;grid-template-columns:minmax(220px,1fr) minmax(120px,1.5fr);gap:16px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line2)}.plan-usage-row>div{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.plan-usage-row b{font-size:13px}.plan-usage-row span:not(.badge){color:var(--muted);font-size:13px}.plan-usage-row progress{width:100%;height:8px;accent-color:var(--plum-mid)}
      .billing-callout{display:grid;gap:4px;padding:14px 16px;margin:16px 0;border:1px solid var(--orange-line);border-left:3px solid var(--orange);border-radius:10px;background:var(--orange-bg);font-size:13px;line-height:1.55}.billing-callout b{color:var(--ink)}.billing-callout span{color:var(--muted)}.billing-form{max-width:700px}.billing-form label:not(.billing-consent){max-width:480px}.billing-consent{display:flex;align-items:flex-start;gap:10px;margin:16px 0;color:var(--ink);font-weight:500;line-height:1.55}.billing-consent input{width:auto;margin:4px 0 0;flex:none}.billing-inline-form{margin-top:18px}.billing-history .billing-table-scroll{overflow-x:auto}.billing-reference{font-size:11px;max-width:190px;overflow-wrap:anywhere}.billing-refund-state{margin-top:5px}.billing-flash{margin:0 0 18px}.billing-flash-success{border-left-color:var(--green)!important}.billing-flash-warning{border-left-color:var(--orange)!important}
      @media(max-width:700px){.billing-heading{align-items:flex-start}.billing-summary-grid{grid-template-columns:1fr}.billing-summary-grid>div{align-items:flex-start}.billing-summary-grid b{max-width:58%}.billing-card-body{padding:18px}.billing-history .card-head{align-items:flex-start;flex-direction:column}.billing-history th,.billing-history td{white-space:nowrap}}
    </style>`;
    res.type("html").send(render(req, "Billing", content));
  });

  app.post("/billing/cancel", requireRole("admin"), csrfCheck, (req, res) => {
    noStore(res);
    try {
      billing.requestCancelAtPeriodEnd(organizationId(req), `staff:${req.staff!.id}`, new Date().toISOString());
      res.redirect(303, "/billing?notice=cancelled");
    } catch (error) {
      res.status(409).type("html").send(render(req, "Billing", `<section class="card"><h1>Cancellation could not be scheduled</h1><p>This subscription cannot be canceled from its current state.</p><a class="btn ghost" href="/billing">Return to Billing</a></section>`));
    }
  });

  app.get("/admin/billing", requireRole("admin"), (req, res) => {
    noStore(res);
    const id = organizationId(req);
    const row = billing.get(id) ?? billing.ensure(id);
    const payments = billing.listPayments(id, 20);
    const paymentRows = payments.map((payment) => `<tr><td>${escapeHtml(fmtDate(String(payment.created_at ?? "")))}</td><td>${escapeHtml(String(payment.kind ?? "").replaceAll("_", " "))}</td><td>${escapeHtml(`${String(payment.status ?? "")}${payment.refund_status ? ` · refund ${String(payment.refund_status).replaceAll("_", " ")}` : ""}`)}</td><td class="mono">${escapeHtml(payment.provider_reference)}</td></tr>`).join("");
    const content = `<div class="billing-page"><div class="billing-heading"><div><div class="eyebrow">ADMINISTRATION</div><h1>Billing operations</h1><p class="sub">Billing state for this workspace only.</p></div><span class="badge b-gray">Enforcement: ${escapeHtml(mode)}</span></div>
      <section class="card"><div class="card-head"><h2>Subscription</h2></div><div class="billing-card-body"><dl class="kv">
        <div><dt>Status</dt><dd><span class="badge b-purple">${escapeHtml(row.status.replaceAll("_", " "))}</span></dd></div>
        <div><dt>Billing contact</dt><dd>${escapeHtml(row.billing_email || "—")}</dd></div>
        <div><dt>Trial ends</dt><dd>${escapeHtml(fmtDate(row.trial_ends_at))}</dd></div>
        <div><dt>Paid through</dt><dd>${escapeHtml(fmtDate(row.current_period_end))}</dd></div>
        <div><dt>Last payment status</dt><dd>${escapeHtml(row.last_payment_status || "—")}</dd></div>
        <div><dt>Last failure</dt><dd>${escapeHtml(row.last_failure_code || "—")}</dd></div>
      </dl></div></section>
      <section class="card nopad"><div class="card-head"><h2>Recent payment events</h2></div><div class="billing-table-scroll"><table><thead><tr><th>Date</th><th>Type</th><th>Status</th><th>Provider reference</th></tr></thead><tbody>${paymentRows || `<tr><td colspan="4" class="muted">No payment history.</td></tr>`}</tbody></table></div></section>
      <p><a class="btn ghost" href="/billing">Open billing and recovery</a></p></div><style>.billing-page{max-width:1120px}.billing-heading{display:flex;align-items:center;justify-content:space-between;gap:18px;margin-bottom:22px}.billing-heading h1{margin:4px 0}.billing-heading .sub{margin:0;color:var(--muted)}.billing-heading .eyebrow{font-size:10px;font-weight:800;letter-spacing:.12em;color:var(--muted)}.billing-card-body{padding:18px 24px 24px}.billing-table-scroll{overflow-x:auto}.mono{overflow-wrap:anywhere}@media(max-width:700px){.billing-heading{align-items:flex-start;flex-direction:column}}</style>`;
    res.type("html").send(render(req, "Billing operations", content));
  });
}
