import { randomBytes } from "node:crypto";
import type { Express } from "express";
import type { Repo } from "../db/repo";
import { BillingRepository } from "../db/billing";
import type { AiRuntime } from "../ai/policy";
import { CreditLedgerError } from "../ai/credits";
import { approvedTerms, usageMonth } from "../billing/credit-terms";
import { processingUsage } from "../billing/processing";
import { beginTopup, eligibleForCheckout, isBillingOwner, kes, oneTimeConsent, topupContext } from "../billing/topup-checkout";
import { requirePublicAppUrl } from "../billing/service";
import { csrfCheck, requireLogin, requireRole } from "./auth";
import { esc } from "./views";

/** No routes in a default, restore-drill, or reconciliation-only installation. */
export function mountTopupRoutes(app: Express, repo: Repo): void {
  if (!topupContext(repo.db)?.sales) return;
  app.post("/billing/ai-topups/checkout", requireLogin, requireRole("admin"), csrfCheck, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const org = req.staff!.organization_id;
    const context = topupContext(repo.db);
    if (!org || !context?.sales || !isBillingOwner(repo.db, context.terms, org, req.staff!.id)) return res.sendStatus(403);
    const fields = ["_csrf", "product_id", "intent", "terms_version", "one_time_consent"];
    if (!req.body || Object.keys(req.body).some(k => !fields.includes(k)) || !fields.every(k => typeof req.body[k] === "string") ||
        !/^[1-9]\d{0,15}$/.test(req.body.product_id)) return res.status(400).send("Use the one-time purchase form in AI usage.");
    try {
      const url = await beginTopup(repo, { organizationId: org, staffId: req.staff!.id, productId: Number(req.body.product_id),
        intent: req.body.intent, termsVersion: req.body.terms_version, consent: req.body.one_time_consent === "on", publicUrl: requirePublicAppUrl() });
      return res.redirect(303, url ?? "/ai-usage#orders");
    } catch (error) {
      const status = error instanceof CreditLedgerError ? 400 : 503;
      return res.status(status).type("html").send(`<p>Checkout unavailable. Check the order history before trying again.</p><a href="/ai-usage#orders">AI usage</a>`);
    }
  });
  // Browser return is deliberately read-only. Ignore every query parameter.
  app.get("/billing/ai-topups/return", requireLogin, requireRole("admin"), (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.redirect(303, "/ai-usage#orders");
  });
}

export function topupHistory(repo: Repo, org: number): string {
  const rows = repo.db.prepare(`SELECT o.id,o.created_at,o.amount_minor,o.credits,o.status,p.label,p.pricing_version,c.error_code,
      (SELECT SUM(l.amount_minor) FROM ai_credit_ledger l WHERE l.organization_id=o.organization_id AND
        l.provider_reference=o.provider_reference AND l.entry_type='reversal') AS refunded,
      EXISTS(SELECT 1 FROM ai_topup_cases x WHERE x.order_id=o.id AND x.status='open') AS review
    FROM ai_topup_orders o JOIN ai_credit_products p ON p.id=o.product_id AND p.organization_id=o.organization_id
    LEFT JOIN ai_topup_checks c ON c.order_id=o.id WHERE o.organization_id=? AND o.currency='KES' ORDER BY o.id DESC LIMIT 50`)
    .all(org) as Array<{ id: number; created_at: string; amount_minor: number; credits: number; status: string; label: string;
      pricing_version: number; error_code: string | null; refunded: number | null; review: number }>;
  if (!rows.length) return "";
  return `<div class="tablewrap"><table><thead><tr><th>Order · UTC</th><th>Pack</th><th>Credits</th><th>One-time price</th><th>Payment</th><th>Reversed</th></tr></thead>
    <tbody>${rows.map(o => {
      const label = o.review ? "Refund or dispute pending" : o.status === "failed" && o.error_code === "checkout_expired" ? "Expired" :
        o.error_code && o.status === "pending" ? "Awaiting verification" : o.refunded && o.status === "paid" ? "Partially refunded" : o.status.replaceAll("_", " ");
      return `<tr><td>#${o.id} · ${esc(o.created_at.slice(0, 16))}</td><td>${esc(o.label)} v${o.pricing_version}</td><td>${o.credits}</td>
        <td>${kes(o.amount_minor)}</td><td>${esc(label)}</td><td>${o.refunded ? kes(o.refunded) : ["reversed", "refunded"].includes(o.status) ? "No grant" : "—"}</td></tr>`;
    }).join("")}</tbody></table></div>`;
}

export function workspaceCreditUsage(repo: Repo, org: number, staffId: number, runtime: AiRuntime | undefined, now: Date) {
  const subscription = new BillingRepository(repo.db).get(org);
  const start = usageMonth(now);
  const end = usageMonth(now, 1);
  const tasks = repo.db.prepare(`SELECT task,actor_kind,actor_staff_id,COUNT(*) AS runs,SUM(customer_credits_settled) AS credits,
      SUM(status='succeeded') AS successes FROM ai_operations WHERE organization_id=?
      AND datetime(created_at)>=datetime(?) AND datetime(created_at)<datetime(?) GROUP BY task,actor_kind,actor_staff_id ORDER BY task,actor_kind`)
    .all(org, start, end) as Array<{ task: string; actor_kind: string; actor_staff_id: number | null; runs: number; successes: number; credits: number }>;
  const holds = repo.db.prepare(`SELECT o.task,r.status,r.credits_reserved,r.created_at FROM ai_credit_reservations r
    JOIN ai_operations o ON o.organization_id=r.organization_id AND o.operation_id=r.operation_id
    WHERE r.organization_id=? AND r.status IN ('active','uncertain') ORDER BY r.id LIMIT 50`).all(org) as
    Array<{ task: string; status: string; credits_reserved: number; created_at: string }>;
  const terms = runtime && approvedTerms(runtime.config);
  const context = topupContext(repo.db);
  const offers = context?.sales && eligibleForCheckout(repo, org, staffId, context, now)
    ? context.service.activeProducts(org).map(product => ({ product, intent: randomBytes(16).toString("hex"),
      termsVersion: context.terms.version, consent: oneTimeConsent(product, context.terms) })) : [];
  const periodStart = subscription?.current_period_verified ? subscription.current_period_start : subscription?.trial_started_at;
  const periodEnd = subscription?.current_period_verified ? subscription.current_period_end : subscription?.trial_ends_at;
  const prices = runtime?.config.enabled ? Object.entries(runtime.config.policy.tasks).map(([task, price]) => ({
    task, credits: price.customerCredits, version: terms?.version ?? price.pipelineVersion,
  })) : [];
  return { periodStart, periodEnd, start, end, tasks, offers, holds, prices,
    history: topupHistory(repo, org), sales: !!context?.sales, test: context?.environment === "test",
    policy: terms ? { included: terms.includedCredits, rollover: terms.rolloverMonths, warning: terms.warningCredits,
      messages: terms.monthlyMessages, attachments: terms.monthlyAttachments, version: terms.version,
      usage: processingUsage(repo.db, org, now), order: runtime?.config.creditPolicy.allocationOrder } : null };
}

export type WorkspaceCreditUsage = ReturnType<typeof workspaceCreditUsage>;
const utc = (time: string) => esc(time.slice(0, 16).replace("T", " "));
export function periodPanel(data: WorkspaceCreditUsage, available: number, paymentHold: boolean): string {
  const p = data.policy;
  const warning = paymentHold ? "AI spending is paused pending payment review." : available < 0 ? "Credit reversal debt blocks new AI work. Contact support."
    : p && available <= p.warning ? "Low credits. New paid tasks may be held. No automatic purchases will be made." : "";
  return `<div class="card"><h2>Usage window</h2>
    ${warning ? `<p role="status" class="badge b-orange" style="white-space:normal">${warning}</p>` : ""}
    <p><b>Subscription:</b> ${data.periodStart && data.periodEnd ? `${utc(data.periodStart)} – ${utc(data.periodEnd)} UTC` : "No verified period"} · <a href="/billing">Billing</a></p>
    <p><b>Usage:</b> ${utc(data.start)} UTC · resets ${utc(data.end)} UTC, independently of renewal.</p>
    ${p ? `<p>Workspace plan-included AI calls: <b>0</b>. AI credits granted by the separately approved AI terms: <b>${p.included}</b> per eligible UTC month · ${p.rollover ? `rolls over ${p.rollover} more month(s)` : "no rollover"}. Earliest expiry first; ties use ${p.order === "expiry_then_included_then_purchased" ? "AI-term credits" : "purchased"} credits first. Terms ${esc(p.version)}.</p>
      <p>Base processing: <b>${p.usage.messages} / ${p.messages}</b> messages · <b>${p.usage.attachments} / ${p.attachments}</b> attachments.</p>` : ""}
    <p class="small muted">Automatic overage is off. Template replies and local previews cost no AI credits. Base processing, storage and provider request limits still apply. Packs do not raise these limits.</p>
  </div>`;
}
export function activityPanel(data: WorkspaceCreditUsage): string {
  return `<div class="card"><h2>Tasks this month</h2>
    <p class="small muted">A new generation is a separate task. Retries of the same request don’t add a second charge. Charges below are gross, before any task corrections.</p>
    ${data.prices.length ? `<p>${data.prices.map(p => `<span class="badge b-gray">${esc(p.task.replaceAll("_", " "))} · ${p.credits} credits · ${esc(p.version)}</span>`).join(" ")}</p>` : ""}
    ${data.tasks.length ? `<div class="tablewrap"><table><thead><tr><th>Task</th><th>Initiated by</th><th>Successful / total</th><th>Credits</th></tr></thead><tbody>
    ${data.tasks.map(t => `<tr><td>${esc(t.task.replaceAll("_", " "))}</td><td>${t.actor_kind === "staff" ? `Staff #${t.actor_staff_id}` : t.actor_kind === "workflow" ? "Automatic workflow" : "System"}</td><td>${t.successes} / ${t.runs}</td><td>${t.credits}</td></tr>`).join("")}</tbody></table></div>` : "<p>No tasks recorded in this window.</p>"}
    <h3>Pending and uncertain holds</h3>
    ${data.holds.length ? `<ul>${data.holds.map(h => `<li>${utc(h.created_at)} UTC · ${esc(h.task.replaceAll("_", " "))} · ${h.status === "active" ? "pending" : "uncertain — under review"} · ${h.credits_reserved} reserved</li>`).join("")}</ul>` : "<p class=\"small muted\">No open credit reservations.</p>"}
  </div>`;
}
export function purchasePanel(data: WorkspaceCreditUsage, csrf: string): string {
  return `<section class="card" id="orders"><h2>Prepaid top-ups ${data.test ? '<span class="badge b-orange">Test only</span>' : ""}</h2>
    ${data.sales ? `<p>One pack per checkout. A return from Paystack does not confirm a purchase. Check your order status before starting another payment.</p>` :
      `<p class="small muted">Paid credit top-ups, checkout and payment acceptance remain disabled until commercial terms, provider prices and safeguards are separately approved.</p>`}
    ${data.offers.map(({ product, termsVersion, intent, consent }) => `<form method="post" action="/billing/ai-topups/checkout" style="margin:16px 0">
      <input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="product_id" value="${product.id}">
      <input type="hidden" name="intent" value="${intent}"><input type="hidden" name="terms_version" value="${esc(termsVersion)}">
      <h3>${esc(product.label)} · ${product.credits} credits · ${kes(product.amount_minor)}</h3>
      <label style="display:flex;gap:10px;align-items:baseline;line-height:1.6;text-transform:none;letter-spacing:normal"><input type="checkbox" name="one_time_consent" required style="flex:none;width:auto">${esc(consent)}</label>
      <button type="submit" class="btn" style="margin-top:12px">Continue to Paystack</button></form>`).join("")}
    ${data.sales && !data.offers.length ? `<p class="small muted">No packs currently available. Only a designated workspace billing owner can check out.</p>` : ""}
    <h3>Recent orders</h3>${data.history || '<p class="small muted">No top-up orders in this workspace.</p>'}
  </section>`;
}
