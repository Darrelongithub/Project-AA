/** Server-owned data-processing approvals. These are not a live legal feed. */
export interface ProviderDataPolicy {
  approved: boolean;
  purpose: string;
  effectiveDate: string;
  termsVersion: string;
  zeroDataRetention: boolean;
  /** Optional owner acceptance for limited-preview/enterprise model IDs. */
  previewAccepted?: boolean;
}

export type ProviderPolicyMap = ReadonlyMap<string, ProviderDataPolicy>;

export function providerPolicyApproved(policies: ProviderPolicyMap, provider: string): boolean {
  const policy = policies.get(provider);
  return Boolean(policy?.approved && policy.purpose.trim() && /^\d{4}-\d{2}-\d{2}$/.test(policy.effectiveDate) &&
    policy.termsVersion.trim());
}

export function parseProviderPolicies(raw: unknown): ProviderPolicyMap | null {
  if (raw === undefined) return new Map();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = new Map<string, ProviderDataPolicy>();
  for (const [provider, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(provider) || !value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some((key) => !["approved", "purpose", "effectiveDate", "termsVersion", "zeroDataRetention", "previewAccepted"].includes(key))) return null;
    if (typeof item.approved !== "boolean" || typeof item.purpose !== "string" || item.purpose.trim().length > 200 ||
        typeof item.effectiveDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.effectiveDate) ||
        typeof item.termsVersion !== "string" || item.termsVersion.trim().length < 1 || item.termsVersion.trim().length > 120 ||
        typeof item.zeroDataRetention !== "boolean" ||
        (item.previewAccepted !== undefined && typeof item.previewAccepted !== "boolean")) return null;
    result.set(provider, {
      approved: item.approved,
      purpose: item.purpose.trim(),
      effectiveDate: item.effectiveDate,
      termsVersion: item.termsVersion.trim(),
      zeroDataRetention: item.zeroDataRetention,
      ...(item.previewAccepted === true ? { previewAccepted: true } : {}),
    });
  }
  return result;
}
