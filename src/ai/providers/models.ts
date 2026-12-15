/** Exact, owner-approved provider model IDs. No wildcard or family matching. */
export const AI_TASK_NAMES = ["compile_workflow", "classify_intent", "extract_unresolved_fields", "draft_reply"] as const;
export type AiTaskName = (typeof AI_TASK_NAMES)[number];

export interface ApprovedModelCapability {
  provider: "gemini" | "groq";
  model: string;
  strictJsonOutput: boolean;
  vision: boolean;
  tasks: readonly AiTaskName[];
  /** Preview/enterprise models require a separately accepted data policy. */
  preview?: boolean;
  note: string;
}

export const APPROVED_MODELS: readonly ApprovedModelCapability[] = Object.freeze([
  {
    provider: "groq", model: "openai/gpt-oss-20b", strictJsonOutput: true, vision: false,
    tasks: ["classify_intent", "compile_workflow", "draft_reply"],
    note: "Groq production text model; strict JSON schema supported.",
  },
  {
    provider: "groq", model: "openai/gpt-oss-120b", strictJsonOutput: true, vision: false,
    tasks: ["classify_intent", "compile_workflow", "draft_reply"],
    note: "Groq production text model; strict JSON schema supported.",
  },
  {
    provider: "groq", model: "qwen/qwen3.8-27b", strictJsonOutput: true, vision: true, preview: true,
    tasks: ["classify_intent", "compile_workflow", "extract_unresolved_fields", "draft_reply"],
    note: "Groq preview multimodal model; max 3 images and 20 MB per request in current docs.",
  },
  {
    provider: "groq", model: "meta-models/muse-spark-open", strictJsonOutput: true, vision: true, preview: true,
    tasks: ["classify_intent", "compile_workflow", "extract_unresolved_fields", "draft_reply"],
    note: "Groq limited-preview/enterprise multimodal model; owner acceptance required.",
  },
  {
    provider: "gemini", model: "gemini-3.8-flash", strictJsonOutput: true, vision: true,
    tasks: ["classify_intent", "compile_workflow", "extract_unresolved_fields", "draft_reply"],
    note: "Stable exact model ID; structured outputs and multimodal/PDF input supported.",
  },
]);

export interface ProviderPolicyPreview {
  previewAccepted?: boolean;
}

/** Return null for unsupported exact IDs, unsupported tasks, or missing preview acceptance. */
export function approvedModelCapability(
  provider: string,
  model: string,
  task: AiTaskName,
  previewPolicy?: ProviderPolicyPreview,
): ApprovedModelCapability | null {
  const found = APPROVED_MODELS.find((entry) => entry.provider === provider && entry.model === model);
  if (!found || !found.strictJsonOutput || !found.tasks.includes(task)) return null;
  if (found.preview && previewPolicy?.previewAccepted !== true) return null;
  return found;
}

export function isProductionProvider(provider: string): boolean {
  return provider === "gemini" || provider === "groq";
}
