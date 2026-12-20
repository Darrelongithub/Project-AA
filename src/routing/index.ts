/**
 * Intelligent routing, spam detection, and duplicate-enquiry detection.
 *
 * All heuristics are deterministic, explainable, and safe-by-default:
 *  - Spam detection flags suspicious messages for review rather than silently deleting them.
 *  - Duplicate detection hashes normalized sender+subject+body so repeated enquiries are linked.
 *  - Routing rules match in position order across keyword, sender, domain, category, and priority.
 */
import { createHash } from "node:crypto";

export interface SpamResult {
  isSpam: boolean;
  score: number;
  reasons: string[];
}

export interface RoutingRuleRow {
  id: number;
  name: string;
  match_type: "keyword" | "sender" | "domain" | "category" | "priority";
  pattern: string;
  department_id: number | null;
  assign_to_staff_id: number | null;
  priority_override: string | null;
  category_override: string | null;
  escalate_after_hours: number | null;
  position: number;
  enabled: number;
}

export interface RoutingMatchInput {
  fromAddress: string;
  subject: string;
  body: string;
  category: string;
  priority: string;
}

export interface RoutingDecision {
  matchedRule: RoutingRuleRow | null;
  departmentId: number | null;
  assignToStaffId: number | null;
  priority: string;
  category: string;
  escalateAfterHours: number | null;
}

const SPAM_PATTERNS: Array<{ re: RegExp; weight: number; reason: string }> = [
  { re: /\b(you have won|lottery winner|claim your prize|inheritance fund|beneficiary of \$)\b/i, weight: 0.55, reason: "Prize/lottery phrasing" },
  { re: /\b(wire transfer|western union|crypto giveaway|guaranteed returns|double your bitcoin|free gift card)\b/i, weight: 0.5, reason: "High-risk financial lure" },
  { re: /\b(verify your password|confirm your bank account|click here immediately|account suspended within 24)\b/i, weight: 0.55, reason: "Phishing urgency pattern" },
  { re: /\b(viagra|cialis|casino bonus|adult dating|work from home \$\d+)\b/i, weight: 0.6, reason: "Unsolicited commercial spam terms" },
  { re: /\b(unsubscribe|opt[- ]out)\b/i, weight: 0.15, reason: "Bulk marketing footer" },
];

export function detectSpam(subject: string, body: string, fromAddress: string): SpamResult {
  const text = `${subject}\n${body}`;
  let score = 0;
  const reasons: string[] = [];

  for (const rule of SPAM_PATTERNS) {
    if (rule.re.test(text)) {
      score += rule.weight;
      reasons.push(rule.reason);
    }
  }

  // Excessive links
  const linkCount = (text.match(/https?:\/\/\S+/gi) ?? []).length;
  if (linkCount >= 6) {
    score += 0.25;
    reasons.push(`Excessive links (${linkCount})`);
  }

  // Excessive uppercase shouting in subject
  const letters = subject.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 12) {
    const upper = subject.replace(/[^A-Z]/g, "").length;
    if (upper / letters.length > 0.75) {
      score += 0.25;
      reasons.push("Mostly uppercase subject");
    }
  }

  // Suspicious sender local-part/domain mismatch
  if (/(?:noreply|no-reply|bulk|promo|mailer-daemon)@/i.test(fromAddress) && /urgent|winner|verify/i.test(subject)) {
    score += 0.25;
    reasons.push("Automated sender with urgent lure");
  }

  const clamped = Number(Math.min(1, score).toFixed(2));
  return {
    isSpam: clamped >= 0.6,
    score: clamped,
    reasons,
  };
}

/** Stable SHA-256 fingerprint for duplicate enquiry detection. */
export function normalizeEnquiryHash(fromAddress: string, subject: string, body: string): string {
  const sender = fromAddress.trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
  const normSubj = subject.trim().toLowerCase().replace(/^(?:re|fwd|fw):\s*/gi, "").replace(/\s+/g, " ");
  const normBody = body.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 600);
  return createHash("sha256").update(`${sender}|${normSubj}|${normBody}`).digest("hex").slice(0, 32);
}

function extractEmail(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim().toLowerCase();
}

export function ruleMatchesRouting(rule: RoutingRuleRow, input: RoutingMatchInput): boolean {
  if (!rule.enabled) return false;
  const pattern = rule.pattern.trim().toLowerCase();
  if (!pattern) return false;
  const senderEmail = extractEmail(input.fromAddress);
  const senderDomain = senderEmail.includes("@") ? senderEmail.split("@")[1] : "";

  switch (rule.match_type) {
    case "keyword": {
      const hay = `${input.subject}\n${input.body}`.toLowerCase();
      return pattern.split(",").map((s) => s.trim()).filter(Boolean).some((term) => hay.includes(term));
    }
    case "sender":
      return pattern.split(",").map((s) => s.trim()).filter(Boolean).some((addr) => senderEmail === addr || senderEmail.endsWith(addr));
    case "domain":
      return pattern.split(",").map((s) => s.trim().replace(/^@/, "")).filter(Boolean).some((dom) => senderDomain === dom || senderDomain.endsWith(`.${dom}`));
    case "category":
      return pattern.split(",").map((s) => s.trim()).filter(Boolean).includes(input.category.toLowerCase());
    case "priority":
      return pattern.split(",").map((s) => s.trim()).filter(Boolean).includes(input.priority.toLowerCase());
    default:
      return false;
  }
}

export function evaluateRoutingRules(rules: RoutingRuleRow[], input: RoutingMatchInput): RoutingDecision {
  const ordered = [...rules].sort((a, b) => a.position - b.position || a.id - b.id);
  for (const rule of ordered) {
    if (ruleMatchesRouting(rule, input)) {
      return {
        matchedRule: rule,
        departmentId: rule.department_id,
        assignToStaffId: rule.assign_to_staff_id,
        priority: rule.priority_override || input.priority,
        category: rule.category_override || input.category,
        escalateAfterHours: rule.escalate_after_hours,
      };
    }
  }
  return {
    matchedRule: null,
    departmentId: null,
    assignToStaffId: null,
    priority: input.priority,
    category: input.category,
    escalateAfterHours: null,
  };
}
