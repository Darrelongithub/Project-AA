/**
 * External-world adapters. Everything with network credentials lives behind
 * these interfaces so the core pipeline is testable without any of them.
 */
import type { Repo } from "../db/repo";
import type { VisionAdapter } from "../extraction/gemini";
import { geminiCategoryLabeler, type CategoryLabeler } from "../categorize";
import type { Watcher } from "../watcher";
import type { AppConfig } from "../config";
import { BudgetedVisionAdapter, GeminiVisionAdapter, MockVisionAdapter } from "../extraction/gemini";
import { recordAiUsageCall } from "../billing/usage";

export { MockVisionAdapter };
import { GeminiWatcher, makeHeuristicWatcher } from "../watcher";
import { ocrImage } from "../extraction/ocr";

/** Optional extras on an outgoing email: the changeable banner and PDF packs. */
export interface SendExtras {
  /** Optional HTML signature block appended under the body when a banner/HTML path is used. */
  signatureHtml?: string;
  /** Optional plain-text signature appended to the body. */
  signatureText?: string;
  attachments?: Array<{ filename: string; mimeType: string; content: Buffer }>;
  banner?: { mime: string; base64: string } | null;
  /** Organization sender identity (PPR P1-5) — applied to the MIME headers. */
  fromName?: string | null;
  fromAddress?: string | null;
  replyTo?: string | null;
}

export interface EmailSender {
  send(to: string, subject: string, body: string, threadId: string, extras?: SendExtras): Promise<void>;
  /**
   * Does this sender put mail on the wire? Required, and read as
   * "not delivering" unless it is exactly `true`: a sender that cannot say for
   * certain must not earn a successful-send record, an outbound email row or an
   * auto-sent decision. Callers compare with `!== true` for that reason, so a
   * new implementation has to state its capability (and TypeScript makes it).
   */
  delivers: boolean;
}

/** Records send attempts in memory. By default it simulates an offline install;
 *  pass `true` in tests that need to model a delivering sender. */
export class MockSender implements EmailSender {
  readonly delivers: boolean;
  constructor(delivers = false) { this.delivers = delivers; }
  sent: Array<{ to: string; subject: string; body: string; threadId: string; attachments: string[]; banner: boolean; fromName: string | null; replyTo: string | null }> = [];
  async send(to: string, subject: string, body: string, threadId: string, extras?: SendExtras): Promise<void> {
    this.sent.push({
      to, subject, body, threadId,
      attachments: (extras?.attachments ?? []).map((a) => a.filename),
      banner: Boolean(extras?.banner),
      fromName: extras?.fromName ?? null,
      replyTo: extras?.replyTo ?? null,
    });
  }
}

export interface Adapters {
  vision: VisionAdapter;
  watcher: Watcher;
  sender: EmailSender;
  ocr?: (image: Buffer, ext?: "png" | "jpg") => Promise<string | null>;
  /** Labels an incoming message with ONE of the tenant's own category keys.
   *  Absent when no Gemini key is reachable — classification then stays
   *  deterministic. */
  categorizer?: CategoryLabeler;
}

/** Gemini credentials are read only from the installation's secret store
 *  (Settings → Connections); environment variables never supply the API key. */
export function resolveGeminiCredentials(cfg: AppConfig, repo?: Repo): { apiKey: string; model: string } | null {
  const apiKey = repo?.getSecret("gemini_api_key").trim() || "";
  if (!apiKey) return null;
  const model = (repo && repo.getSetting("gemini_model", "").trim()) || cfg.geminiModel;
  return { apiKey, model };
}

function accountForGeminiCall(repo: Repo, input: { organizationId?: number; purpose: string; model: string; inputBytes: number }): void {
  // recordAiUsageCall reserves atomically when enforcement is on, so two
  // concurrent requests cannot both consume the final monthly slot.
  recordAiUsageCall(repo.db, { ...input, organizationId: input.organizationId ?? 1 });
}

export function buildAdapters(cfg: AppConfig, sender: EmailSender, repo?: Repo): Adapters {
  const credentials = resolveGeminiCredentials(cfg, repo);
  const useGemini = cfg.mode === "live" && credentials !== null;
  const geminiModel = credentials?.model ?? cfg.geminiModel;

  // Live vision gets the resilience wrapper: SHA-256 result cache, daily
  // budget and a circuit breaker. Mock mode stays unwrapped (no budget to
  // burn, and tests assert on MockVisionAdapter directly).
  let vision: VisionAdapter = useGemini
    ? new GeminiVisionAdapter(credentials!.apiKey, geminiModel)
    : new MockVisionAdapter();
  if (useGemini && repo) {
    vision = new BudgetedVisionAdapter(vision, repo.visionCacheStore(), undefined, undefined, undefined, geminiModel);
  }

  // Construct the Gemini watcher ONCE — the old lambda re-required the SDK
  // and re-instantiated the model on every single email.
  const watcher: Watcher = useGemini
    ? (() => {
        const w = new GeminiWatcher(credentials!.apiKey, geminiModel);
        return async (input) => {
          try {
            if (repo) accountForGeminiCall(repo, {
              organizationId: input.organizationId, purpose: "watcher",
              model: geminiModel, inputBytes: Buffer.byteLength(JSON.stringify(input)),
            });
            return await w.watch(input);
          } catch (error) {
            return { flagged: true, concerns: [`watcher was not run (${error instanceof Error ? error.message : "usage check failed"}) — failing closed to manual review`], source: "gemini" };
          }
        };
      })()
    : makeHeuristicWatcher();

  // Classification is a sensor, never a decision-maker: it only runs when the
  // tenant has defined its own category keys AND a stored secret is available.
  const rawCategorizer = credentials
    ? geminiCategoryLabeler({ apiKey: credentials.apiKey, model: credentials.model })
    : undefined;
  const categorizer: CategoryLabeler | undefined = rawCategorizer
    ? async (input, categories) => {
        if (repo) accountForGeminiCall(repo, {
          organizationId: input.organizationId, purpose: "message_classifier",
          model: geminiModel, inputBytes: Buffer.byteLength(JSON.stringify({ input, categories })),
        });
        return rawCategorizer(input, categories);
      }
    : undefined;

  return {
    vision,
    watcher,
    sender,
    ocr: cfg.disableOcr ? undefined : ocrImage,
    categorizer,
  };
}

export interface PipelineContext {
  repo: Repo;
  adapters: Adapters;
  /** path for the JSONL mirror of decision logs; undefined disables it */
  jsonlPath?: string;
}
