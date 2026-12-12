/** Paid AI-credit top-ups are deliberately unavailable until separate approvals. */
import { afterEach, describe, expect, it } from "vitest";
import { AiCreditLedger } from "../src/ai/credits";
import { AiTopupService } from "../src/billing/ai-topups";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { freshRepo } from "./helpers";
import type { Repo } from "../src/db/repo";

let repo: Repo | undefined;
afterEach(() => {
  repo?.db.close();
  repo = undefined;
});

function routePaths(router: any): string[] {
  return (router?.stack ?? []).flatMap((layer: any) => [
    ...(layer.route ? (Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]) : []),
    ...routePaths(layer.handle),
  ].filter((path: unknown): path is string => typeof path === "string"));
}

describe("AI top-up release gate", () => {
  it("blocks order creation and fulfillment when paid products are not enabled", () => {
    repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const service = new AiTopupService(repo.db, { paidProductsEnabled: false, ownerApproved: false });
    const product = service.createProductVersion({
      organizationId,
      productKey: "synthetic-ai-credit-pack",
      pricingVersion: 1,
      label: "Synthetic disabled pack",
      credits: 100,
      amountMinor: 500,
      currency: "KES",
      ownerApproved: true,
      approvedByStaffId: 1,
      approvedAt: "2026-12-01T00:00:00.000Z",
      sourceUrl: "https://prices.example.test/ai-credits-v1",
    });
    expect(product.owner_approved).toBe(0);
    expect(product.paid_enabled).toBe(0);

    expect(() => service.createOrder({
      organizationId, productId: product.id, quantity: 1,
      idempotencyKey: "synthetic-disabled-order", provider: "paystack",
    })).toThrow(/disabled/i);

    const ledger = new AiCreditLedger(repo.db, { approved: false, currency: "KES" });
    expect(() => service.fulfillVerified({
      organizationId,
      orderId: 1,
      provider: "paystack",
      providerReference: "synthetic-provider-reference",
      status: "success",
      amountMinor: 500,
      currency: "KES",
      eventId: "synthetic-disabled-event",
      bodySha256: "a".repeat(64),
      ledger,
    })).toThrow(/disabled/i);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_topup_orders`).get() as { n: number }).n).toBe(0);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_credit_ledger WHERE entry_type='purchase'`).get() as { n: number }).n).toBe(0);
  });

  it("does not register AI top-up checkout or fulfillment routes in the web app", () => {
    repo = freshRepo();
    const ctx: PipelineContext = {
      repo,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
    };
    const paths = routePaths((createApp({ repo, ctx }) as any)._router);
    expect(paths.some((path) => /ai[-_/]?top[-_/]?ups?/i.test(path))).toBe(false);
    expect(paths.some((path) => /(?:checkout|fulfill).*(?:ai|credit)|(?:ai|credit).*(?:checkout|fulfill)/i.test(path))).toBe(false);
  });
});
