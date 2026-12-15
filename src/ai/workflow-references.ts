import type { Repo } from "../db/repo";
import { QUEUES } from "../rules/queues";
import { LIFECYCLE_ORDER } from "../types";
import type { WorkflowReferences } from "./workflow";

/** Same tenant-owned reference universe as the web route, without web imports. */
export function workflowReferencesForRepo(repo: Repo, organizationId: number): WorkflowReferences {
  const caseTypes = repo.listCaseTypes(organizationId);
  return {
    caseTypeCodes: caseTypes.map((type) => type.code),
    categoryKeys: repo.listEmailCategories(organizationId).map((category) => category.key),
    queueKeys: [...new Set([...QUEUES.map((queue) => queue.key), ...caseTypes.flatMap((type) => (type.queues ?? []).map((queue) => queue.id))])],
    stageKeys: [...new Set([...LIFECYCLE_ORDER, ...caseTypes.flatMap((type) => (type.stages ?? []).map((stage) => stage.id))])],
    staffIds: repo.listStaff(organizationId).filter((member) => member.active === 1).map((member) => member.id),
    templateKeys: repo.listTemplates(organizationId).map((template) => template.key),
    documentKeys: [...new Set(caseTypes.flatMap((type) => repo.listDocumentDefinitions(type.id).map((definition) => definition.key)))],
    reminderKeys: [],
  };
}

/** Resolve a case-type code strictly inside one organization. */
export function caseTypeIdForCode(repo: Repo, organizationId: number, code: string): number | null {
  const match = repo.listCaseTypes(organizationId).find((type) => type.code === code);
  return match ? Number(match.id) : null;
}
