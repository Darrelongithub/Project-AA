import { describe, expect, it } from "vitest";
import { getPlanUsage } from "../src/billing/usage";
import { syncOrganizationMailbox, backfillOrganizationMailbox, transitionMailboxConnection } from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { PipelineContext } from "../src/pipeline/adapters";
import { freshRepo } from "./helpers";

const requiredScopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, token = `token-${address}`) => ({
  actor: "f-p2-regression", address, clientId: "test-client", clientSecret: "test-secret", refreshToken: token,
  grantedScopes: requiredScopes, verifiedAt: "2026-12-16T00:00:00.000Z",
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value?: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve: (value?: T) => resolve(value as T) };
}

describe("mailbox P2 regressions", () => {
  it("F08 — an in-flight old-generation backfill cannot stamp the new grant's bookkeeping", async () => {
    const repo = freshRepo({ name: "F08 stale backfill" });
    const organizationId = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, organizationId, "connect", grant("f08@example.test", "old-token"));
    const started = deferred();
    const release = deferred();
    const lookbacks: number[] = [];
    let block365 = false;
    const deps = {
      repo,
      ctx: { repo, adapters: {} } as PipelineContext,
      clientFactory: () => ({
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async (days: number) => {
          lookbacks.push(days);
          if (block365 && days === 365) {
            started.resolve();
            await release.promise;
          }
          return [];
        },
      }) as unknown as GmailClient,
    };
    const recorded: number[] = [];
    for (const days of [90, 90, 30]) {
      await backfillOrganizationMailbox(deps, organizationId, days);
      recorded.push(repo.getMailConnection(organizationId)!.backfill_through_days);
    }
    block365 = true;
    const pass = backfillOrganizationMailbox(deps, organizationId, 365);
    await started.promise;
    const oldGeneration = repo.getMailConnection(organizationId)!.generation;
    transitionMailboxConnection(repo, organizationId, "reconnect", grant("f08@example.test", "new-token"));
    const newGeneration = repo.getMailConnection(organizationId)!.generation;
    release.resolve();
    const result = await pass;

    expect(result.error).toBeNull();
    expect(lookbacks).toEqual([90, 90, 30, 365]);
    expect(recorded).toEqual([90, 90, 90]);
    expect(oldGeneration).toBe(1);
    expect(newGeneration).toBe(2);
    expect(repo.getMailConnection(organizationId)?.refresh_token).toBe("new-token");
    expect(repo.getMailConnection(organizationId)?.backfill_through_days).toBe(90);
    repo.db.close();
  });

  it("F15 — supplied direct lookback values use finite/round/clamp/default semantics", async () => {
    const repo = freshRepo({ name: "F15 direct lookback" });
    const organizationId = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, organizationId, "connect", grant("f15@example.test"));
    const seen: number[] = [];
    const deps = {
      repo,
      ctx: { repo, adapters: {} } as PipelineContext,
      clientFactory: () => ({
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async (days: number) => { seen.push(days); return []; },
      }) as unknown as GmailClient,
    };
    for (const value of [0, -1, 9999, Number.NaN, null] as Array<number | null>) {
      await syncOrganizationMailbox(deps, organizationId, { lookbackDays: value as number });
    }

    expect(seen).toEqual([1, 1, 365, 14, 14]);
    repo.db.close();
  });

  it("F14 — lifecycle reconnect and replacement consume one slot, verification/disconnect consume none", () => {
    const previousEnforcement = process.env.BILLING_ENFORCEMENT;
    process.env.BILLING_ENFORCEMENT = "enforce";
    const repo = freshRepo({ name: "F14 capacity authority" });
    const organizationId = repo.listOrganizations()[0].id;
    try {
      transitionMailboxConnection(repo, organizationId, "connect", grant("f14@example.test"));
      expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(1);
      transitionMailboxConnection(repo, organizationId, "reconnect", grant("f14@example.test", "reconnected-token"));
      expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(1);
      transitionMailboxConnection(repo, organizationId, "replace_address", grant("f14-new@example.test", "replacement-token"));
      expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(1);
      transitionMailboxConnection(repo, organizationId, "manual_save", {
        actor: "test-admin", address: "manual@example.test", clientId: "client", clientSecret: "secret", refreshToken: "manual-token",
      });
      expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(0);
      transitionMailboxConnection(repo, organizationId, "disconnect", { actor: "test-admin" });
      expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(0);
    } finally {
      repo.db.close();
      if (previousEnforcement === undefined) delete process.env.BILLING_ENFORCEMENT;
      else process.env.BILLING_ENFORCEMENT = previousEnforcement;
    }
  });
});
