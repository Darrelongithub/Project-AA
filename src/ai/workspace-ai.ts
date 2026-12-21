/**
 * Workspace-level AI enablement (customer side) — distinct from the
 * platform operator pause (`ai_paused`, set only from the platform console).
 *
 * Defaults are fail-closed: a new workspace has `ai_enabled` unset, so AI is
 * disabled for it until a workspace administrator (home-org, non-demo)
 * enables it after accepting the current versioned extra-cost disclosure.
 * The acceptance is recorded in the existing per-organization settings store
 * with actor + timestamp, and audited. Dispatch requires ALL of:
 * customer-enabled, current acceptance, not operator-paused, not suspended
 * (deployment policy / provider / credit gates still apply on top).
 *
 * The platform operator pause remains the single `ai_paused` control: the
 * platform Resume action only clears that flag and can never enable a
 * customer-disabled workspace or substitute for a missing acceptance.
 *
 * Scope note: this acceptance covers EXTRA COST only (prepaid credits, no
 * subscription-included AI, no automatic top-up/overage). Provider /
 * data-sharing disclosure and consent are tracked separately and are NOT
 * implemented here — do not claim otherwise.
 */
import type { Repo } from "../db/repo";

export const AI_COST_DISCLOSURE_VERSION = "ai-extra-cost-v1";

/** Server-owned disclosure text. The client cannot alter its meaning: the
 *  enable route validates the submitted version + checkbox against these
 *  constants, never client-supplied wording. */
export const AI_COST_DISCLOSURE_TEXT =
  "AI features are extra-cost features and are not included in the subscription price. " +
  "Each validated AI task consumes prepaid AI credits at the per-task price shown in AI usage; " +
  "generating a new result is a new charge, while retrying the same request is not charged twice. " +
  "There is no automatic top-up and no automatic overage: when your prepaid balance is exhausted, " +
  "AI tasks stop until credits are added. Local processing (including template replies and local " +
  "document reading) continues without AI credits. You can disable workspace AI at any time.";

export const AI_ENABLED_SETTING = "ai_enabled";
export const AI_COST_DISCLOSURE_VERSION_SETTING = "ai_cost_disclosure_version";
export const AI_COST_DISCLOSURE_ACCEPTED_BY_SETTING = "ai_cost_disclosure_accepted_by";
export const AI_COST_DISCLOSURE_ACCEPTED_BY_USERNAME_SETTING = "ai_cost_disclosure_accepted_by_username";
export const AI_COST_DISCLOSURE_ACCEPTED_AT_SETTING = "ai_cost_disclosure_accepted_at";

export interface WorkspaceAiAcceptance {
  version: string;
  staffId: number;
  username: string;
  acceptedAt: string;
}

export interface WorkspaceAiState {
  customerEnabled: boolean;
  operatorPaused: boolean;
  suspended: boolean;
  acceptance: WorkspaceAiAcceptance | null;
  acceptanceCurrent: boolean;
  /** True only when every workspace-level gate permits dispatch. */
  dispatchAllowed: boolean;
  blockedReason: "suspended" | "operator_paused" | "customer_disabled" | "acceptance_missing" | "acceptance_stale" | null;
}

export interface WorkspaceAiActor {
  staffId: number;
  username: string;
}

function parseAcceptance(repo: Repo, organizationId: number): WorkspaceAiAcceptance | null {
  const version = repo.getOrganizationSetting(organizationId, AI_COST_DISCLOSURE_VERSION_SETTING, "");
  const staffIdRaw = repo.getOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_BY_SETTING, "");
  const username = repo.getOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_BY_USERNAME_SETTING, "");
  const acceptedAt = repo.getOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_AT_SETTING, "");
  const staffId = Number(staffIdRaw);
  if (!version || !Number.isSafeInteger(staffId) || staffId < 1 || !username || !acceptedAt
    || !Number.isFinite(Date.parse(acceptedAt))) return null;
  return { version, staffId, username, acceptedAt };
}

export function workspaceAiState(repo: Repo, organizationId: number): WorkspaceAiState {
  const exists = repo.getOrganization(organizationId) !== undefined;
  const customerEnabled = exists && repo.getOrganizationSetting(organizationId, AI_ENABLED_SETTING, "0") === "1";
  const operatorPaused = repo.getOrganizationSetting(organizationId, "ai_paused", "0") === "1";
  const suspended = repo.isOrganizationSuspended(organizationId);
  const acceptance = exists ? parseAcceptance(repo, organizationId) : null;
  const acceptanceCurrent = acceptance?.version === AI_COST_DISCLOSURE_VERSION;
  const dispatchAllowed = exists && customerEnabled && acceptanceCurrent && !operatorPaused && !suspended;
  const blockedReason = dispatchAllowed ? null
    : suspended ? "suspended"
    : operatorPaused ? "operator_paused"
    : !customerEnabled ? "customer_disabled"
    : !acceptance ? "acceptance_missing"
    : "acceptance_stale";
  return { customerEnabled, operatorPaused, suspended, acceptance, acceptanceCurrent, dispatchAllowed, blockedReason };
}

/** The production gateway pause callback: dispatch needs every gate open. */
export function workspaceAiDispatchBlocked(repo: Repo, organizationId: number): boolean {
  return !workspaceAiState(repo, organizationId).dispatchAllowed;
}

/**
 * Generative provider/data-sharing approval — a SEPARATE approval from the
 * extra-cost acceptance above, and separate from Cloud Vision opt-in. The
 * generative disclosure + consent mechanism has NOT shipped (it is a pending
 * owner/legal track), so this predicate is deliberately fail-closed: no
 * generative provider dispatch — including generative vision — is permitted
 * until that track records a real, versioned, attributed workspace approval.
 * Neither the `ai-extra-cost-v1` acceptance nor a Cloud Vision
 * opt-in/acknowledgement may substitute for it. When the track lands,
 * implement the setting check HERE (same versioned/actor/timestamp/audited
 * pattern as the cost acceptance) and nowhere else.
 */
export function generativeDataSharingApproved(
  _repo: Repo,
  _organizationId: number,
): boolean {
  return false;
}

/** Every workspace-level gate for GENERATIVE provider dispatch: customer
 *  enablement + current extra-cost acceptance + not operator-paused/suspended
 *  AND provider/data-sharing approval. Deployment-policy, provider-approval,
 *  budget and credit gates in the gateway still apply on top. */
export function generativeDispatchAllowed(repo: Repo, organizationId: number): boolean {
  return !workspaceAiDispatchBlocked(repo, organizationId)
    && generativeDataSharingApproved(repo, organizationId);
}

/**
 * Record acceptance of the CURRENT extra-cost disclosure and enable workspace
 * AI. Authorization (home-org workspace administrator) is enforced by the
 * route; this function validates the server-owned version + explicit
 * acceptance and records actor + timestamp atomically.
 */
export function acceptWorkspaceAiCostDisclosure(
  repo: Repo,
  organizationId: number,
  actor: WorkspaceAiActor,
  version: string,
  accepted: boolean,
  now: Date = new Date(),
): WorkspaceAiState {
  if (!repo.getOrganization(organizationId)) throw new Error("Unknown workspace.");
  if (version !== AI_COST_DISCLOSURE_VERSION) {
    throw new Error("This is not the current AI extra-cost disclosure version. Reload AI usage and accept the current disclosure.");
  }
  if (accepted !== true) throw new Error("Acceptance of the AI extra-cost disclosure is required to enable workspace AI.");
  if (!Number.isSafeInteger(actor.staffId) || actor.staffId < 1 || !actor.username.trim()) {
    throw new Error("Workspace AI enablement requires an attributed workspace administrator.");
  }
  const acceptedAt = now.toISOString();
  repo.db.transaction(() => {
    repo.setOrganizationSetting(organizationId, AI_ENABLED_SETTING, "1");
    repo.setOrganizationSetting(organizationId, AI_COST_DISCLOSURE_VERSION_SETTING, AI_COST_DISCLOSURE_VERSION);
    repo.setOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_BY_SETTING, String(actor.staffId));
    repo.setOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_BY_USERNAME_SETTING, actor.username);
    repo.setOrganizationSetting(organizationId, AI_COST_DISCLOSURE_ACCEPTED_AT_SETTING, acceptedAt);
    repo.audit(null, actor.username, "workspace_ai_cost_disclosure_accepted",
      `organization #${organizationId}: extra-cost disclosure ${AI_COST_DISCLOSURE_VERSION} accepted; workspace AI enabled`);
  }).immediate();
  return workspaceAiState(repo, organizationId);
}

/** Customer-side disable. The acceptance record is kept as history; dispatch
 *  stays blocked until an administrator re-enables with current acceptance. */
export function disableWorkspaceAi(repo: Repo, organizationId: number, actor: WorkspaceAiActor): WorkspaceAiState {
  if (!repo.getOrganization(organizationId)) throw new Error("Unknown workspace.");
  repo.db.transaction(() => {
    repo.setOrganizationSetting(organizationId, AI_ENABLED_SETTING, "0");
    repo.audit(null, actor.username, "workspace_ai_disabled",
      `organization #${organizationId}: workspace AI disabled by the workspace administrator`);
  }).immediate();
  return workspaceAiState(repo, organizationId);
}
