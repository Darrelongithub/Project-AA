/**
 * Capacity/expense planning from the MEASURED workload evidence plus clearly
 * labelled planning inputs. This is not a production load test and does not
 * quote vendors. It deliberately refuses to invent provider quotas.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CapacityScenarios {
  version: string; frozenAt: string; measuredEvidence: string; measuredRun: string;
  profiles: { name: string; emailsPerWorkspaceMonth: number; docsPerEmail: number }[];
  workspaces: number[];
  burst: { peakMultiplier: number; windowHours: number; note: string };
  retentionMonths: number;
  commercial: { subscriptionMinor: number; subscriptionCurrency: string; subscriptionNote: string;
    topupRevenuePerWorkspaceMinor: number; topupIllustrativeMinor: number; topupIllustrativeCredits: number;
    topupAttachRate: number; topupNote: string; paymentCardShare: number; paymentMpesaShare: number;
    internationalShare: number; cardFee: number; mpesaFee: number; internationalFee: number; feeSource: string;
    usdPerKes: number; fxNote: string };
  costs: { hostTiers: { maxWorkspaces: number; usdMonth: number; label: string }[]; storageUsdPerGbMonth: number;
    backupShare: number; supportShare: number; overheadShare: number; note: string };
  provider: { model: string; priceSource: string; priceAccessed: string; usdPerMillionInput: number; usdPerMillionOutput: number;
    classifyInputTokens: number; classifyOutputTokens: number; visionInputTokens: number; visionOutputTokens: number;
    visionFallbackDocsShare: number; note: string };
  quota: { rpdPerProject: number | null; note: string };
}
export interface MeasuredBasis {
  label: string; messages: number; cpuSecondsPerMessage: number; p95LatencyMs: number; messagesPerSecond: number;
  dbBytesPerMessage: number; rssPeakBytes: number; docsPerMessage: number; criticalFieldExactRate: number;
  unsupportedReplies: number; unsafeAutoSends: number; sqliteBusyErrors: number; errors: number;
  cpuUserMs: number; cpuSystemMs: number; dbBytes: number; docRows: number;
}
interface RunLike {
  label: string; metrics: { messages: number; cpuUserMs: number; cpuSystemMs: number; p95LatencyMs: number;
    messagesPerSecond: number; dbBytes: number; rssPeakBytes: number; docRows: number; criticalFieldExact: number;
    unsupportedReplies: number; unsafeAutoSends: number; sqliteBusyErrors: number; errors: number };
}

export function loadScenarios(path = join(process.cwd(), "docs", "capacity-scenarios.v1.json")): CapacityScenarios {
  const scenarios = JSON.parse(readFileSync(path, "utf8")) as CapacityScenarios;
  if (!scenarios.profiles.length || !scenarios.workspaces.length || !scenarios.costs.hostTiers.length) throw new Error("Invalid capacity scenarios");
  if (scenarios.costs.hostTiers.some(t => !(t.maxWorkspaces >= 1) || !(t.usdMonth >= 0))) throw new Error("Invalid host tiers");
  return scenarios;
}

export function measuredBasis(evidencePath = join(process.cwd(), "docs", "workload-results-2026-12-12.json"), label = "current/heldOut"): MeasuredBasis {
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as { runs: RunLike[] };
  const run = evidence.runs.find(r => r.label === label);
  if (!run) throw new Error(`Measured run ${label} is missing; run npm run bench:workload first`);
  const m = run.metrics;
  return { label, messages: m.messages, cpuSecondsPerMessage: (m.cpuUserMs + m.cpuSystemMs) / 1000 / m.messages,
    p95LatencyMs: m.p95LatencyMs, messagesPerSecond: m.messagesPerSecond, dbBytesPerMessage: m.dbBytes / m.messages,
    rssPeakBytes: m.rssPeakBytes, docsPerMessage: m.docRows / m.messages,
    criticalFieldExactRate: m.docRows ? m.criticalFieldExact / m.docRows : 0, unsupportedReplies: m.unsupportedReplies,
    unsafeAutoSends: m.unsafeAutoSends, sqliteBusyErrors: m.sqliteBusyErrors, errors: m.errors,
    cpuUserMs: m.cpuUserMs, cpuSystemMs: m.cpuSystemMs, dbBytes: m.dbBytes, docRows: m.docRows };
}

function hostTier(costs: CapacityScenarios["costs"], workspaces: number) {
  return costs.hostTiers.find(tier => workspaces <= tier.maxWorkspaces) ?? costs.hostTiers[costs.hostTiers.length - 1];
}


export function computeCapacity(scenarios: CapacityScenarios, measured: MeasuredBasis) {
  const c = scenarios.commercial;
  const results = [];
  for (const workspaces of scenarios.workspaces) {
    for (const profile of scenarios.profiles) {
      const messages = workspaces * profile.emailsPerWorkspaceMonth;
      const docs = Math.round(messages * profile.docsPerEmail);
      const cpuSeconds = messages * measured.cpuSecondsPerMessage;
      const cpuHours = cpuSeconds / 3600;
      const wallHours = messages / measured.messagesPerSecond / 3600;
      const averagePerHour = messages / (30 * 24);
      const peakMessagesPerHour = Math.ceil(averagePerHour * scenarios.burst.peakMultiplier);
      const peakDocsPerHour = Math.ceil((docs / (30 * 24)) * scenarios.burst.peakMultiplier);
      const peakMessagesPerSecond = peakMessagesPerHour / 3600;
      const measuredHeadroom = peakMessagesPerSecond / measured.messagesPerSecond;
      const storageGb = (messages * measured.dbBytesPerMessage * scenarios.retentionMonths) / 1e9;
      const backupGb = storageGb * (1 + scenarios.costs.backupShare);
      const tier = hostTier(scenarios.costs, workspaces);
      // Hosts are bounded by peak throughput with 50% headroom; tenant count is
      // never a universal upgrade trigger. One OCR worker process per host in
      // this measured design; architecture gates are reported separately.
      const hosts = Math.max(1, Math.ceil(measuredHeadroom / 0.5));
      const hostUsd = hosts * tier.usdMonth;
      const storageUsd = (storageGb + backupGb) * scenarios.costs.storageUsdPerGbMonth;
      const classifyIn = messages * scenarios.provider.classifyInputTokens;
      const classifyOut = messages * scenarios.provider.classifyOutputTokens;
      const visionDocs = Math.round(docs * scenarios.provider.visionFallbackDocsShare);
      const visionIn = visionDocs * scenarios.provider.visionInputTokens;
      const visionOut = visionDocs * scenarios.provider.visionOutputTokens;
      const providerUsd = ((classifyIn + visionIn) / 1e6) * scenarios.provider.usdPerMillionInput +
        ((classifyOut + visionOut) / 1e6) * scenarios.provider.usdPerMillionOutput;
      const subscriptionRevenue = workspaces * c.subscriptionMinor;
      const topupRevenue = Math.round(c.topupRevenuePerWorkspaceMinor * workspaces);
      const illustrativeTopup = Math.round(workspaces * c.topupAttachRate * c.topupIllustrativeMinor);
      const revenue = subscriptionRevenue + topupRevenue;
      const feeRate = c.paymentCardShare * c.cardFee + c.paymentMpesaShare * c.mpesaFee + c.internationalShare * c.internationalFee;
      const fees = Math.round(revenue * feeRate);
      const usdToKes = 1 / c.usdPerKes;
      const infra = Math.round((hostUsd + storageUsd) * usdToKes);
      const providerKes = Math.round(providerUsd * usdToKes);
      const support = Math.round(revenue * scenarios.costs.supportShare);
      const overhead = Math.round(revenue * scenarios.costs.overheadShare);
      const expense = fees + infra + providerKes + support + overhead;
      const architectureGate = workspaces > 20 || measuredHeadroom > 0.5
        ? "PostgreSQL/coordinated-queue assessment required before this load" : "single-process SQLite measured basis only";
      results.push({ workspaces, profile: profile.name, emailsPerWorkspaceMonth: profile.emailsPerWorkspaceMonth,
        docsPerEmail: profile.docsPerEmail, messages, docs, cpuHours: Number(cpuHours.toFixed(2)), wallHours: Number(wallHours.toFixed(2)),
        peakMessagesPerHour, peakDocsPerHour, peakMessagesPerSecond: Number(peakMessagesPerSecond.toFixed(2)),
        measuredHeadroom: Number(measuredHeadroom.toFixed(2)), hosts, hostTier: tier.label, storageGb: Number(storageGb.toFixed(2)),
        backupGb: Number(backupGb.toFixed(2)), providerRequests: messages + visionDocs, providerUsd: Number(providerUsd.toFixed(2)),
        subscriptionRevenueMinor: subscriptionRevenue, topupRevenueMinor: topupRevenue, illustrativeTopupMinor: illustrativeTopup,
        feesMinor: fees, infraMinor: infra, providerMinor: providerKes, supportMinor: support, overheadMinor: overhead,
        expenseMinor: expense, contributionMinor: revenue - expense, contributionWithIllustrativeTopupMinor: revenue + illustrativeTopup - expense,
        contributionAtSupport30Minor: revenue + illustrativeTopup - (fees + infra + providerKes + Math.round(revenue * 0.3) + overhead),
        contributionAtSupport50Minor: revenue + illustrativeTopup - (fees + infra + providerKes + Math.round(revenue * 0.5) + overhead),
        architectureGate, quota: scenarios.quota.rpdPerProject === null ? "unknown (verify project quota)" : scenarios.quota.rpdPerProject });
    }
  }
  return results;
}

export function capacityMarkdown(scenarios: CapacityScenarios, measured: MeasuredBasis, results: ReturnType<typeof computeCapacity>): string {
  const lines = [
    "| Workspaces | Profile | Messages/mo | Docs/mo | CPU h/mo | Peak msg/h | Peak msg/s | Hosts | Storage+backup GB | Provider USD (est.) | Revenue KES | Expense KES | Contribution KES | Gate |",
    "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const r of results) lines.push(`| ${r.workspaces} | ${r.profile} | ${r.messages} | ${r.docs} | ${r.cpuHours} | ${r.peakMessagesPerHour} | ${r.peakMessagesPerSecond} | ${r.hosts} | ${(r.storageGb + r.backupGb).toFixed(1)} | ${r.providerUsd} | ${r.subscriptionRevenueMinor + r.topupRevenueMinor} | ${r.expenseMinor} | ${r.contributionMinor} | ${r.architectureGate} |`);
  lines.push("", `Measured basis: ${measured.label}, ${measured.messages} messages, ${(measured.cpuSecondsPerMessage * 1000).toFixed(1)} ms CPU/message, p95 ${measured.p95LatencyMs} ms, ${measured.messagesPerSecond} msg/s, ${(measured.dbBytesPerMessage / 1024).toFixed(1)} KiB/message, ${(measured.rssPeakBytes / 1024 / 1024).toFixed(0)} MiB peak RSS.`);
  lines.push(`Reporting currency: ${scenarios.commercial.subscriptionCurrency}; ${scenarios.provider.note} Planning inputs are not owner-approved prices.`);
  return lines.join("\n");
}
