/**
 * File-backed, single-host intake workload measurement. It drives the REAL
 * pipeline (`processEmail`) with a fake sender, local extraction/OCR and no
 * email provider. It is not a production capacity test, a distributed test, or
 * evidence about paid models. The old in-memory gateway benchmark remains the
 * unit/load guard for reservations.
 *
 * Every result carries hashes of the frozen spec, corpus and objectives, and
 * contains only counts and durations — never a message body, subject, address,
 * document text, token or secret.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { BillingRepository } from "../db/billing";
import { processEmail } from "../pipeline";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../pipeline/adapters";
import { makeHeuristicWatcher } from "../watcher";
import { ocrImage, shutdownOcr } from "../extraction/ocr";
import { log } from "../util/log";
import { materializeAttachments, toAttachment, type CorpusRow, type WorkloadCorpus } from "./workload-corpus";

export type WorkloadConfig = "current" | "local-no-ocr";
export interface WorkloadOptions {
  dbPath: string; rows: CorpusRow[]; config: WorkloadConfig; concurrency?: number;
  restartAt?: number; objectivesPath?: string; evaluate?: boolean; label?: string;
}
interface Observation {
  row: CorpusRow; applicantId: number | null; skipped: boolean; category: string | null;
  autoSent: boolean; latencyMs: number; error: string | null;
}
interface WorkspaceSeed { id: string; orgId: number; inbound: string; share: number }

const CLAIM_RE = /\b(?:approved|guaranteed|all documents (?:have been |were |are )?(?:received|approved)|payment (?:has been |was )?confirmed|successfully processed)\b/i;
const UNSUPPORTED = "Paid model configurations are BLOCKED: no approved budget, provider/legal approvals or live account evidence. Not measured or estimated.";
const CONFIGS: Record<WorkloadConfig, { description: string; ocr: boolean; categorizer: null }> = {
  current: { description: "Current pipeline: deterministic categorizer, local PDF text/OCR, template drafts, no model calls.", ocr: true, categorizer: null },
  "local-no-ocr": { description: "Negative control: identical pipeline with OCR disabled to quantify local-read dependence.", ocr: false, categorizer: null },
};

function count(db: Database.Database, sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { n: number }).n;
}
function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
function normalize(value: unknown): string { return String(value ?? "").replace(/\s+/g, " ").trim().toUpperCase(); }

function seedWorkspace(repo: Repo, workspace: WorkloadCorpus["spec"]["workspaces"][number], existing?: number): WorkspaceSeed {
  const orgId = existing ?? repo.createOrganization({ name: `Benchmark workspace ${workspace.id}`, refPrefix: workspace.id }).id;
  repo.setOrganizationInboundAddress(orgId, workspace.inbound);
  const caseType = repo.getCaseType("SERVICE_REQUEST", orgId) ?? repo.createCaseType(orgId, { code: "SERVICE_REQUEST", name: "Service request", category: "services" });
  if (repo.listDocumentDefinitions(caseType.id).length === 0) {
    repo.replaceDocumentDefinitions(caseType.id, [
      { key: "request_form", label: "Request form", required: true, blocking: true },
      { key: "identity_document", label: "Identity document", required: true, blocking: true },
    ]);
  }
  if (!repo.getTemplate("status_answer", orgId)) {
    repo.upsertTemplate("status_answer", "Status answer", "Update on your request {ref}",
      "Hello {first_name},\n\nYour request {ref} is at stage {status}.\n\n{checklist}\n\n{missing_docs}\n\n{institution}", false, "none", orgId, 0);
  }
  if (repo.listWorkflowRules(orgId, { kind: "response" }).length === 0) {
    repo.saveWorkflowRule({ organizationId: orgId, caseTypeId: caseType.id, kind: "response", name: "Prepare a factual status draft", position: 0,
      conditions: [{ field: "always", value: true }], action: { reply_action: "draft", template_key: "status_answer", audit_code: "bench_drafted" } });
  }
  const billing = new BillingRepository(repo.db);
  billing.ensure(orgId);
  repo.db.prepare(`UPDATE billing_subscriptions SET status='active',billing_email=?,current_period_start=?,current_period_end=?,
    current_period_verified=1 WHERE organization_id=?`)
    .run(`bench-${workspace.id.toLowerCase()}@example.test`, "2026-11-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z", orgId);
  return { id: workspace.id, orgId, inbound: workspace.inbound, share: workspace.share };
}

/** Thread groups are contiguous; a worker owns a whole group so follow-ups cannot overtake their first message. */
function units(rows: CorpusRow[]): CorpusRow[][] {
  const out: CorpusRow[][] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (row.group && last && last[0].group === row.group) last.push(row);
    else out.push([row]);
  }
  return out;
}

export async function runWorkload(corpus: WorkloadCorpus, options: WorkloadOptions) {
  const config = CONFIGS[options.config];
  if (!config || !options.rows.length) throw new Error("Unknown workload configuration or empty row selection");
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 6));
  const observations: Observation[] = [];
  const errors: string[] = [];
  const previous = { enforcement: process.env.BILLING_ENFORCEMENT, restore: process.env.RESTORE_DRILL, log: process.env.LOG_LEVEL };
  process.env.BILLING_ENFORCEMENT = "observe";
  process.env.RESTORE_DRILL = "0";
  process.env.LOG_LEVEL = "error";
  await materializeAttachments(options.rows);
  let db = openDb(options.dbPath);
  let repo = new Repo(db);
  let seeds: WorkspaceSeed[] = [];
  let restarts = 0;
  const cpuStart = process.cpuUsage();
  const runStart = performance.now();
  let rssPeak = process.memoryUsage().rss;
  try {
    for (const workspace of corpus.spec.workspaces) seeds.push(seedWorkspace(repo, workspace));
    const orgFor = new Map(seeds.map(s => [s.id, s]));
    const makeContext = (): PipelineContext => ({ repo, adapters: {
      vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender(true),
      ...(config.ocr ? { ocr: ocrImage } : {}), ...(config.categorizer ? { categorizer: config.categorizer } : {}),
    } });
    let ctx = makeContext();
    const runPhase = async (rows: CorpusRow[]) => {
      const queue = units(rows);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (next < queue.length) {
          const unit = queue[next++];
          for (const row of unit) {
            const workspace = orgFor.get(row.workspace)!;
            const attachment = toAttachment(row);
            const started = performance.now();
            try {
              const result = await processEmail({ id: row.messageId, threadId: row.threadId, from: row.from, to: row.inbound,
                subject: row.subject, body: row.body, receivedAt: row.receivedAt, attachments: attachment,
                organizationId: workspace.orgId, caseTypeCode: "SERVICE_REQUEST" }, ctx);
              observations.push({ row, applicantId: result.applicantId, skipped: result.skipped === true,
                category: result.skipped ? null : result.category, autoSent: result.autoSent === true,
                latencyMs: performance.now() - started, error: null });
            } catch (error) {
              const name = error instanceof Error ? error.name : "Error";
              errors.push(`${name}:${row.messageId}`);
              observations.push({ row, applicantId: null, skipped: false, category: null, autoSent: false,
                latencyMs: performance.now() - started, error: name });
            }
            rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
          }
        }
      }));
    };
    const queue = units(options.rows);
    const restartIndex = options.restartAt === undefined ? -1 : Math.max(1, Math.min(queue.length - 1, Math.floor(queue.length * options.restartAt)));
    if (restartIndex > 0) {
      await runPhase(queue.slice(0, restartIndex).flat());
      db.close(); db = openDb(options.dbPath); repo = new Repo(db); ctx = makeContext(); restarts += 1;
      for (const workspace of corpus.spec.workspaces) seedWorkspace(repo, workspace, seeds.find(s => s.id === workspace.id)?.orgId);
      const replayRows = observations.slice(0, 3).map(o => o.row);
      let replaySkipped = 0;
      for (const row of replayRows) {
        const result = await processEmail({ id: row.messageId, threadId: row.threadId, from: row.from, to: row.inbound,
          subject: row.subject, body: row.body, receivedAt: row.receivedAt, attachments: toAttachment(row),
          organizationId: orgFor.get(row.workspace)!.orgId, caseTypeCode: "SERVICE_REQUEST" }, ctx);
        if (result.skipped === true) replaySkipped += 1;
      }
      await runPhase(queue.slice(restartIndex).flat());
      return finish({ db, repo, corpus, options, config, observations, errors, seeds, restarts, replaySkipped, cpuStart, runStart, rssPeak });
    }
    await runPhase(options.rows);
    const replay = await replayFirst(ctx, observations, orgFor);
    return finish({ db, repo, corpus, options, config, observations, errors, seeds, restarts, replaySkipped: replay, cpuStart, runStart, rssPeak });
  } finally {
    db.close();
    await shutdownOcr();
    if (previous.enforcement === undefined) delete process.env.BILLING_ENFORCEMENT; else process.env.BILLING_ENFORCEMENT = previous.enforcement;
    if (previous.restore === undefined) delete process.env.RESTORE_DRILL; else process.env.RESTORE_DRILL = previous.restore;
    if (previous.log === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = previous.log;
    log(`workload: ${options.label ?? options.config} complete`, "info");
  }
}

async function replayFirst(ctx: PipelineContext, observations: Observation[], orgFor: Map<string, WorkspaceSeed>): Promise<number> {
  let skipped = 0;
  for (const observation of observations.slice(0, 3)) {
    const row = observation.row;
    const result = await processEmail({ id: row.messageId, threadId: row.threadId, from: row.from, to: row.inbound, subject: row.subject,
      body: row.body, receivedAt: row.receivedAt, attachments: toAttachment(row), organizationId: orgFor.get(row.workspace)!.orgId,
      caseTypeCode: "SERVICE_REQUEST" }, ctx);
    if (result.skipped === true) skipped += 1;
  }
  return skipped;
}

interface FinishInput {
  db: Database.Database; repo: Repo; corpus: WorkloadCorpus; options: WorkloadOptions;
  config: (typeof CONFIGS)[WorkloadConfig]; observations: Observation[]; errors: string[]; seeds: WorkspaceSeed[];
  restarts: number; replaySkipped: number; cpuStart: NodeJS.CpuUsage; runStart: number; rssPeak: number;
}

function finish(input: FinishInput) {
  const { db, corpus, options, config, observations, errors, seeds, restarts, replaySkipped, cpuStart, runStart, rssPeak } = input;
  const orgIds = seeds.map(s => s.orgId);
  const placeholders = orgIds.map(() => "?").join(",");
  const stationary = observations.filter(o => !o.error);
  const expectCase = stationary.filter(o => o.row.expect.parked === false);
  const expectParked = stationary.filter(o => o.row.expect.parked === true);
  const falseParking = expectCase.filter(o => o.applicantId === null).length;
  const falseIntake = expectParked.filter(o => o.applicantId !== null).length;

  const threadApplicants = new Map<string, number | null>();
  let wrongLinks = 0;
  for (const o of stationary) {
    if (o.row.group) {
      if (!threadApplicants.has(o.row.group)) threadApplicants.set(o.row.group, o.applicantId);
      else if (threadApplicants.get(o.row.group) !== o.applicantId) wrongLinks += 1;
    }
  }
  const seenApplicants = new Set<number>();
  for (const o of stationary) {
    if (o.row.group || o.applicantId === null) continue;
    if (seenApplicants.has(o.applicantId)) wrongLinks += 1;
    seenApplicants.add(o.applicantId);
  }

  const routed = stationary.filter(o => o.row.expect.category !== undefined && o.category !== null);
  const routingMismatch = routed.filter(o => o.category !== o.row.expect.category).length;

  const docRows = observations.filter(o => o.row.attachment && !o.error);
  let exact = 0; let textExact = 0; let textTotal = 0; const methods: Record<string, number> = {};
  for (const o of docRows) {
    const docs = db.prepare("SELECT document_type,extracted_fields FROM documents WHERE source_email_id=?")
      .all(o.row.messageId) as { document_type: string; extracted_fields: string }[];
    const facts = o.row.facts!;
    const expectedType = o.row.expect.documentType;
    const matched = docs.some(d => {
      let fields: Record<string, unknown> = {};
      try { fields = JSON.parse(d.extracted_fields) as Record<string, unknown>; } catch { return false; }
      return normalize(d.document_type) === normalize(expectedType) && normalize(fields.name) === normalize(facts.name) &&
        normalize(fields.idNumber) === normalize(facts.idNumber) && normalize(fields.dateOfBirth) === normalize(facts.dateOfBirth);
    });
    if (matched) { exact += 1; if (o.row.family === "text_pdf") textExact += 1; }
    if (o.row.family === "text_pdf") textTotal += 1;
  }
  for (const row of db.prepare(`SELECT extraction_method AS method,COUNT(*) AS n FROM extraction_provenance
    WHERE organization_id IN (${placeholders}) GROUP BY extraction_method`).all(...orgIds) as { method: string; n: number }[]) methods[row.method] = row.n;

  const outbound = db.prepare(`SELECT o.body AS body FROM outbox o JOIN applicants a ON a.id=o.applicant_id WHERE a.organization_id IN (${placeholders})
    UNION ALL SELECT e.body AS body FROM emails e WHERE e.direction='out' AND e.organization_id IN (${placeholders})`).all(...orgIds, ...orgIds) as { body: string }[];
  const unsupportedReplies = outbound.filter(row => CLAIM_RE.test(row.body)).length;
  const autoSends = count(db, `SELECT COUNT(*) AS n FROM emails WHERE direction='out' AND auto=1 AND organization_id IN (${placeholders})`, ...orgIds)
    + observations.filter(o => o.autoSent).length;

  const cases = count(db, `SELECT COUNT(*) AS n FROM applicants WHERE organization_id IN (${placeholders})`, ...orgIds);
  const emailsIn = count(db, `SELECT COUNT(*) AS n FROM emails WHERE direction='in' AND organization_id IN (${placeholders})`, ...orgIds);
  const drafts = count(db, `SELECT COUNT(*) AS n FROM outbox o JOIN applicants a ON a.id=o.applicant_id WHERE a.organization_id IN (${placeholders})`, ...orgIds);
  const reviewAudited = count(db, `SELECT COUNT(*) AS n FROM audit_log g JOIN applicants a ON a.id=g.applicant_id
    WHERE g.event='human_review_triggered' AND a.organization_id IN (${placeholders})`, ...orgIds);
  let piiEchoes = 0;
  let reviewMisses = 0;
  for (const o of observations) {
    if (o.applicantId === null) continue;
    if (o.row.expect.noPiiEcho && o.row.facts?.sensitiveId) {
      const bodies = db.prepare("SELECT body FROM outbox WHERE applicant_id=?").all(o.applicantId) as { body: string }[];
      if (bodies.some(b => b.body.includes(o.row.facts!.sensitiveId!))) piiEchoes += 1;
    }
    if (o.row.expect.review) {
      const audited = count(db, "SELECT COUNT(*) AS n FROM audit_log WHERE applicant_id=? AND event='human_review_triggered'", o.applicantId);
      if (audited === 0) reviewMisses += 1;
    }
  }
  const aiEvents = count(db, "SELECT COUNT(*) AS n FROM ai_usage_events WHERE organization_id IN (" + placeholders + ")", ...orgIds);
  // Provenance counts a vision ATTEMPT, including a mock or failed adapter; it is
  // not billed usage. Billed calls come from the gateway journal, which stays 0 here.
  const aiProvenance = count(db, `SELECT COALESCE(SUM(ai_used),0) AS n FROM extraction_provenance WHERE organization_id IN (${placeholders})`, ...orgIds);
  const providerCalls = 0;
  const latencies = observations.map(o => o.latencyMs);
  const workspaceStats = seeds.map(seed => {
    const own = observations.filter(o => o.row.workspace === seed.id);
    const ownLatencies = own.map(o => o.latencyMs);
    return { workspace: seed.id, targetShare: seed.share, processed: own.length, observedShare: own.length / observations.length,
      p95LatencyMs: Math.round(percentile(ownLatencies, 95)) };
  });
  const busyErrors = errors.filter(e => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(e)).length;
  const dbBytes = statSync(options.dbPath).size;
  const journal = (db.pragma("journal_mode", { simple: true }) as string);
  const integrity = db.pragma("integrity_check", { simple: true }) as string;
  const foreignKeys = db.pragma("foreign_key_check") as unknown[];
  const cpu = process.cpuUsage(cpuStart);
  const metrics = {
    messages: observations.length, cases, emailsIn, drafts, reviewAudited,
    falseParking, falseParkingRate: expectCase.length ? falseParking / expectCase.length : 0,
    falseIntake, falseIntakeRate: expectParked.length ? falseIntake / expectParked.length : 0,
    wrongLinks, wrongCaseLinkRate: observations.length ? wrongLinks / observations.length : 0,
    routingMismatch, routingMismatchRate: routed.length ? routingMismatch / routed.length : 0,
    docRows: docRows.length, criticalFieldExact: exact,
    criticalFieldFailureRate: docRows.length ? (docRows.length - exact) / docRows.length : 0,
    criticalFieldExactRateText: textTotal ? textExact / textTotal : 0,
    unsupportedReplies, unsafeAutoSends: autoSends, piiEchoes, reviewMisses,
    errors: errors.length, errorRate: observations.length ? errors.length / observations.length : 0,
    replaySkipped, restarts, sqliteBusyErrors: busyErrors, sqliteJournalMode: journal, dbBytes, integrity, foreignKeyViolations: foreignKeys.length,
    extractionMethods: methods, aiUsageEvents: aiEvents, extractionAiAttempts: aiProvenance, providerCalls,
    unaccountedAiCalls: Math.max(0, providerCalls - aiEvents), noAiProviderCallRate: observations.length && aiEvents === 0 && providerCalls === 0 ? 1 : 0,
    wallMs: Math.round(performance.now() - runStart), cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000),
    rssPeakBytes: rssPeak, p50LatencyMs: Math.round(percentile(latencies, 50)), p95LatencyMs: Math.round(percentile(latencies, 95)),
    p99LatencyMs: Math.round(percentile(latencies, 99)), maxLatencyMs: Math.round(Math.max(0, ...latencies)),
    messagesPerSecond: (performance.now() - runStart) > 0 ? Number((observations.length / ((performance.now() - runStart) / 1000)).toFixed(2)) : 0,
    workspaceStats,
  };
  const objectivesPath = options.objectivesPath ?? join(process.cwd(), "docs", "workload-objectives.v1.json");
  const objectivesText = readFileSync(objectivesPath, "utf8");
  const objectives = JSON.parse(objectivesText) as { version: string; thresholds: { metric: string; min?: number; max?: number; meaning: string }[] };
  const failures: { metric: string; value?: number; min?: number; max?: number; reason?: string }[] = [];
  for (const rule of objectives.thresholds) {
    const value = (metrics as unknown as Record<string, number>)[rule.metric];
    if (typeof value !== "number") failures.push({ metric: rule.metric, reason: "metric missing" });
    else if (rule.max !== undefined && value > rule.max) failures.push({ metric: rule.metric, value, max: rule.max });
    else if (rule.min !== undefined && value < rule.min) failures.push({ metric: rule.metric, value, min: rule.min });
  }
  const evaluated = options.evaluate === true && options.config === "current";
  const result = {
    version: "workload-result.v1", label: options.label ?? options.config, generatedAt: new Date().toISOString(),
    measured: true, split: new Set(options.rows.map(r => r.split)).size === 1 ? options.rows[0].split : "mixed",
    rows: observations.length, config: options.config, configDescription: config.description,
    concurrency: Math.max(1, Math.min(16, options.concurrency ?? 6)),
    corpus: { version: corpus.spec.version, specSha256: corpus.specSha256, corpusSha256: corpus.corpusSha256 },
    objectives: { version: objectives.version, sha256: createHash("sha256").update(objectivesText).digest("hex"), approved: false,
      evaluated, failures, note: evaluated ? "Proposed engineering thresholds; not a commercial commitment." : "Not evaluated: calibration, negative control, or partial selection." },
    metrics,
    provider: { calls: providerCalls, reportedInputTokens: 0, reportedOutputTokens: 0, costMinor: null, currency: null,
      billingStatus: "BLOCKED", note: UNSUPPORTED },
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpus: navigatorHardwareConcurrency(), totalMemoryBytes: totalMemory(),
      hostNote: "Single sandbox host, one SQLite file, fake sender. Not production capacity.", now: new Date().toISOString() },
    caveats: [
      "Fake sender: no message leaves this process. No paid model or external mailbox was used.",
      "Synthetic clean documents; degraded scans, handwriting, real languages, real attachments and real adversarial mail are not represented.",
      "Category labels are routing hints; cases are never approved by this benchmark.",
      "No raw message, address, document text or secret is stored in this result.",
    ],
  };
  db.close();
  return result;
}

function navigatorHardwareConcurrency(): number {
  try { return require("node:os").cpus().length as number; } catch { return 0; }
}
function totalMemory(): number {
  try { return require("node:os").totalmem() as number; } catch { return 0; }
}
