/**
 * External-world adapters. Everything with network credentials lives behind
 * these interfaces so the core pipeline is testable without any of them.
 */
import type { Repo } from "../db/repo";
import type { VisionAdapter } from "../extraction/gemini";
import type { CategoryLabeler } from "../categorize";
import type { AiRuntime } from "../ai/policy";
import type { Watcher } from "../watcher";
import type { AppConfig } from "../config";
import { BudgetedVisionAdapter, MockVisionAdapter } from "../extraction/gemini";
import { loadAiDeploymentConfig, createAiRuntime } from "../ai/policy";
import { GeminiProviderExecutor } from "../ai/providers/gemini";
import { GroqProviderExecutor } from "../ai/providers/groq";
import { providerPolicyApproved } from "../ai/provider-policy";
import { GatewayVisionAdapter, makeGatewayCategoryLabeler } from "../ai/adapters";
import { CloudVisionAdapter, loadCloudVisionConfig } from "../extraction/cloudVision";
import { workspaceAiDispatchBlocked } from "../ai/workspace-ai";
import type { SendResult } from "../ingestion/gmailClient";

export { MockVisionAdapter };
import { makeHeuristicWatcher } from "../watcher";
import { ocrImage } from "../extraction/ocr";

/** Optional extras on an outgoing email: the changeable banner and PDF packs. */
export interface SendExtras {
  /** Which tenant this message is sent FOR. Required for per-tenant mailbox
   *  routing: without it a router cannot know whose sender to use. */
  organizationId?: number;
  /** Optional HTML signature block appended under the body when a banner/HTML path is used. */
  signatureHtml?: string;
  /** Optional plain-text signature appended to the body. */
  signatureText?: string;
  attachments?: Array<{ filename: string; mimeType: string; content: Buffer }>;
  banner?: { mime: string; base64: string } | null;
  /** Optional RFC 5322 Message-ID. Deliberately NOT a provider idempotency
   *  key: Gmail does not deduplicate on it, so it is evidence of what was
   *  attempted, never a guarantee that a retry cannot duplicate. */
  messageId?: string;
  /** Organization sender identity (PPR P1-5) — applied to the MIME headers. */
  fromName?: string | null;
  fromAddress?: string | null;
  replyTo?: string | null;
}

export interface EmailSender {
  /**
   * Put one message on the wire THROUGH ONE ORGANIZATION'S SENDER.
   *
   * `organizationId` is required and last: a reply for customer A must leave
   * through customer A's connected mailbox, never through whichever mailbox
   * happens to be connected for somebody else. A sender implementation that
   * cannot honour a tenant must say so via `deliversFor` rather than silently
   * using another organization's credentials.
   */
  send(to: string, subject: string, body: string, threadId: string, extras: SendExtras | undefined, organizationId: number): Promise<SendResult>;
  /**
   * Does this sender put mail on the wire FOR THAT ORGANIZATION? Read as
   * "not delivering" unless it is exactly `true`: a sender that cannot say for
   * certain must not earn a successful-send record, an outbound email row or an
   * auto-sent decision. Callers compare with `!== true` for that reason, so a
   * new implementation has to state its capability (and TypeScript makes it).
   */
  deliversFor(organizationId: number): boolean;
  /**
   * Does ANY organization's sender deliver right now? Used only for the
   * console-wide banner ("mail is not connected anywhere"); per-send decisions
   * use `deliversFor`.
   */
  delivers: boolean;
}

/** Records send attempts in memory. By default it simulates an offline install;
 *  pass `true` in tests that need to model a delivering sender. */
export class MockSender implements EmailSender {
  readonly delivers: boolean;
  constructor(delivers = false) { this.delivers = delivers; }
  sent: Array<{ to: string; subject: string; body: string; threadId: string; attachments: string[]; banner: boolean; fromName: string | null; replyTo: string | null; fromAddress: string | null; organizationId: number }> = [];
  /** A mock sender models an installation-wide wire: whatever it was told it
   *  delivers for, it delivers for every organization. A test that needs a
   *  per-organization answer uses `OrganizationRoutedSender`. */
  deliversFor(_organizationId: number): boolean { return this.delivers; }
  async send(to: string, subject: string, body: string, threadId: string, extras: SendExtras | undefined, organizationId: number): Promise<SendResult> {
    this.sent.push({
      to, subject, body, threadId,
      attachments: (extras?.attachments ?? []).map((a) => a.filename),
      banner: Boolean(extras?.banner),
      fromName: extras?.fromName ?? null,
      replyTo: extras?.replyTo ?? null,
      fromAddress: extras?.fromAddress ?? null,
      organizationId,
    });
    return { providerMessageId: `mock-${this.sent.length}`, providerThreadId: threadId || null };
  }
}

/**
 * Does this sender put mail on the wire FOR THAT ORGANIZATION?
 *
 * Tolerant by design: a sender implementation predating the per-organization
 * contract (or one that simply omits the method at runtime) is read as "does
 * not deliver", never as "assume it does". The pipeline and the reminder sweep
 * both ask through here so an undeclared sender cannot earn a sent record.
 */
export function senderDeliversFor(sender: EmailSender, organizationId: number): boolean {
  const probe = (sender as Partial<EmailSender>).deliversFor;
  if (typeof probe === "function") {
    try {
      return probe.call(sender, organizationId) === true;
    } catch {
      return false;
    }
  }
  // A sender that predates the per-organization contract cannot answer for one
  // tenant; it can only say whether it delivers at all. That installation-wide
  // answer is honoured ONLY because the sender cannot be more specific — a
  // sender that implements `deliversFor` is never second-guessed.
  return (sender as Partial<EmailSender>).delivers === true;
}

export interface Adapters {
  vision: VisionAdapter;
  /** Optional Cloud Vision OCR fallback (Tier 3b). Present only when a repo
   *  is available to resolve per-workspace opt-in; the adapter itself
   *  enforces every workspace gate per call. Separate from Groq/Gemini
   *  generative-AI enablement and from AI credits. */
  cloudVision?: VisionAdapter;
  watcher: Watcher;
  sender: EmailSender;
  ocr?: (image: Buffer, ext?: "png" | "jpg") => Promise<string | null>;
  /** Labels an incoming message with ONE of the tenant's own category keys.
   *  Absent when live mode, credentials, or the approved policy gate is closed;
   *  classification then stays deterministic. */
  categorizer?: CategoryLabeler;
  /** Server-owned policy, provider registry and ledger; omitted in mock tests. */
  aiRuntime?: AiRuntime;
}

/** The Gemini credential is read only from the installation's secret store
 *  (the platform console); environment variables never supply the API key.
 *  The task model comes from the approved deployment policy, not this secret. */
export function resolveGeminiCredentials(repo?: Repo): { apiKey: string } | null {
  if (!repo) return null;
  try {
    const apiKey = repo.getPlatformSecret("gemini_api_key").trim();
    return apiKey ? { apiKey } : null;
  } catch {
    // P1: an undecryptable / wrong-key AI credential is never used. The
    // platform console surfaces the stored state; dispatch stays disabled.
    return null;
  }
}

/** Platform-managed Groq credential; environment variables are never read. */
export function resolveGroqCredentials(repo?: Repo): { apiKey: string } | null {
  if (!repo) return null;
  try {
    const apiKey = repo.getPlatformSecret("groq_api_key").trim();
    return apiKey ? { apiKey } : null;
  } catch {
    return null;
  }
}

export function buildAdapters(cfg: AppConfig, sender: EmailSender, repo?: Repo): Adapters {
  const gemini = resolveGeminiCredentials(repo);
  const groq = resolveGroqCredentials(repo);
  const deployment = loadAiDeploymentConfig();
  const hasEnabledProviderWork = cfg.mode === "live" && Boolean(gemini || groq) && deployment.enabled;
  const providerRegistry = new Map<string, import("../ai/gateway").AiProviderExecutor>();
  if (hasEnabledProviderWork && gemini && providerPolicyApproved(deployment.providerPolicies, "gemini")) {
    providerRegistry.set("gemini", new GeminiProviderExecutor(gemini.apiKey).execute);
  }
  if (hasEnabledProviderWork && groq && providerPolicyApproved(deployment.providerPolicies, "groq")) {
    providerRegistry.set("groq", new GroqProviderExecutor(groq.apiKey).execute);
  }
  const aiRuntime = repo ? createAiRuntime({
    db: repo.db,
    config: deployment,
    providers: providerRegistry,
    // The gateway callback is the dispatch authority for foreground AND
    // deferred-replay work: every workspace-level gate must be open —
    // customer-enabled with current extra-cost acceptance, not
    // operator-paused (`ai_paused`), not suspended. (src/ai/deferred.ts
    // additionally uses `ai_paused` only as a claim-scheduling filter;
    // replay still passes through gateway.run, so a customer-disabled
    // workspace can never dispatch.)
    isWorkspacePaused: (organizationId) => workspaceAiDispatchBlocked(repo, organizationId),
  }) : undefined;
  const canCall = (provider?: string): boolean => Boolean(aiRuntime && deployment.enabled && provider && providerRegistry.has(provider));
  const visionPolicy = deployment.policy.tasks.extract_unresolved_fields;
  const categoryPolicy = deployment.policy.tasks.classify_intent;
  const useVision = canCall(visionPolicy?.provider);

  let vision: VisionAdapter = useVision && aiRuntime
    ? new GatewayVisionAdapter(aiRuntime)
    : new MockVisionAdapter();
  if (useVision && repo && visionPolicy) {
    // Cache hits are scoped to an organization. Gateway accounting records
    // actual provider attempts before network I/O; this wrapper does not create
    // a second, legacy usage event.
    vision = new BudgetedVisionAdapter(vision, repo.visionCacheStore(), undefined, undefined, undefined, visionPolicy.model, true);
  }

  // The optional model watcher is deliberately not enabled by this runtime:
  // deterministic checks and mandatory human review remain authoritative.
  const watcher: Watcher = makeHeuristicWatcher();
  const categorizer = canCall(categoryPolicy?.provider) && aiRuntime
    ? makeGatewayCategoryLabeler(aiRuntime)
    : undefined;

  return {
    vision,
    // Cloud Vision is configured per workspace at call time (policy +
    // opt-in + acknowledgement + credential + free-pool reservation), so
    // one adapter serves all tenants; it is never enabled by the
    // generative-AI deployment policy above.
    ...(repo ? { cloudVision: new CloudVisionAdapter(repo, loadCloudVisionConfig()) } : {}),
    watcher,
    sender,
    ocr: cfg.disableOcr ? undefined : ocrImage,
    categorizer,
    ...(aiRuntime ? { aiRuntime } : {}),
  };
}

export interface PipelineContext {
  repo: Repo;
  adapters: Adapters;
  /** path for the JSONL mirror of decision logs; undefined disables it */
  jsonlPath?: string;
}
