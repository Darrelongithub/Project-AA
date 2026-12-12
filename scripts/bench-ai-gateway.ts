/**
 * Synthetic, in-memory measurement of the gateway's concurrent dispatch gate.
 * This never imports a real provider adapter or opens a network connection.
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AiCreditLedger } from "../src/ai/credits";
import {
  AiGateway,
  authorizedAiSystemContext,
  type AiProviderExecutor,
  type AiRuntimePolicy,
} from "../src/ai/gateway";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";

interface Options { requests: number; concurrency: number; delayMs: number; }
function parseArgs(argv: string[]): Options {
  const options: Options = { requests: 200, concurrency: 16, delayMs: 5 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!["--requests", "--concurrency", "--delay-ms"].includes(flag)) throw new Error(`unknown argument: ${flag}`);
    const value = Number(argv[++index]);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${flag} must be a positive integer`);
    if (flag === "--requests") options.requests = Math.min(value, 5_000);
    else if (flag === "--concurrency") options.concurrency = Math.min(value, options.requests);
    else options.delayMs = Math.min(value, 500);
  }
  options.concurrency = Math.min(options.concurrency, options.requests);
  return options;
}

export async function run(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  const previousSecretsKey = process.env.SECRETS_ENCRYPTION_KEY;
  process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  let db: ReturnType<typeof openDb> | null = null;
  try {
    db = openDb(":memory:");
    const repo = new Repo(db);
    const organizationId = repo.createOrganization({ name: "Synthetic AI capacity workspace" }).id;
    const creditPolicy = { approved: true, allocationOrder: "expiry_then_included_then_purchased" as const, currency: "KES" };
    const credits = new AiCreditLedger(db, creditPolicy);
    credits.grant({
      organizationId, businessKey: "synthetic-capacity-grant", credits: options.requests + 1,
      currency: "KES", sourceType: "included", actor: { kind: "system" },
    });

    const task = {
      provider: "synthetic", model: "synthetic-capacity-model", promptVersion: "capacity-v1", pipelineVersion: "gateway-v1",
      customerCredits: 1, customerCreditCurrency: "KES", providerCurrency: "KES", worstCaseCostMinor: 1,
      maxInputBytes: 2_000, maxOutputTokens: 10, timeoutMs: 10_000,
    };
    const policy: AiRuntimePolicy = {
      enabled: true, ownerApproved: true, providerPricesVerified: true, providerBudgetCurrency: "KES",
      maxProviderRequestsPerDay: options.requests + 10, maxProviderRequestsPerOrganizationPerDay: options.requests + 10,
      maxInputBytesPerDay: options.requests * 1_000, maxOutputTokensPerDay: options.requests * task.maxOutputTokens,
      maxConcurrentGlobal: options.concurrency, maxConcurrentPerOrganization: options.concurrency,
      maxDailyProviderSpendMinor: options.requests * 2, tasks: { classify_intent: task },
    };

    let active = 0;
    let peakActive = 0;
    let providerCalls = 0;
    const provider: AiProviderExecutor = async () => {
      providerCalls += 1;
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        return { output: { label: "general_enquiry", confidence: 0.95 }, usage: { inputTokens: 12, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
      } finally {
        active -= 1;
      }
    };
    const gateway = new AiGateway(db, credits, policy, new Map([["synthetic", provider]]));
    const context = authorizedAiSystemContext({ organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true });

    const started = performance.now();
    const results = await Promise.all(Array.from({ length: options.requests }, (_, index) => gateway.run({
      context,
      task: "classify_intent",
      idempotencyKey: `synthetic-capacity-${index}`,
      input: { subject: `synthetic request ${index}`, body: "no personal data", categories: ["general_enquiry"] },
      validateOutput: (value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        const row = value as Record<string, unknown>;
        return row.label === "general_enquiry" && typeof row.confidence === "number" ? row : null;
      },
    })));
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const succeeded = results.filter((result) => result.status === "succeeded").length;
    const queued = results.filter((result) => result.status === "queued").length;
    const unexpected = results.length - succeeded - queued;
    const summary = {
      benchmark: "synthetic gateway concurrency gate",
      externalNetwork: false,
      realProvider: false,
      requestsSubmitted: options.requests,
      configuredConcurrency: options.concurrency,
      syntheticProviderDelayMs: options.delayMs,
      providerCalls,
      peakProviderConcurrency: peakActive,
      succeeded,
      queued,
      unexpectedResults: unexpected,
      elapsedMs,
      submissionRatePerSecond: Number((options.requests / Math.max(elapsedMs / 1_000, 0.001)).toFixed(1)),
      interpretation: "Synthetic in-memory control-path measurement only; not a provider, production, or tenant-capacity claim.",
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (peakActive > options.concurrency || providerCalls > options.concurrency || unexpected !== 0 || succeeded + queued !== options.requests) {
      throw new Error("Synthetic gateway concurrency invariant failed.");
    }
  } finally {
    db?.close();
    if (previousSecretsKey === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
    else process.env.SECRETS_ENCRYPTION_KEY = previousSecretsKey;
  }
}

if (require.main === module) {
  run().catch((error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
