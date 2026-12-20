/**
 * Sensitive information and compliance-risk detection for inbound email.
 *
 * Flags messages containing personal identifiers (national ID, passport,
 * KRA PIN, payment card numbers validated with Luhn), safeguarding/child-safety
 * language, medical information, or legal/regulatory threats so they are
 * ALWAYS held for human review rather than answered automatically.
 *
 * Never logs raw sensitive values — returns only flag keys and labels.
 */

export interface SensitiveFlag {
  key: string;
  label: string;
  severity: "medium" | "high" | "critical";
}

export interface SensitiveScanResult {
  sensitive: boolean;
  flags: SensitiveFlag[];
  highestSeverity: "none" | "medium" | "high" | "critical";
}

function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const KEYWORD_RULES: Array<{ key: string; label: string; severity: SensitiveFlag["severity"]; re: RegExp }> = [
  {
    key: "safeguarding",
    label: "Safeguarding / child welfare",
    severity: "critical",
    re: /\b(abuse|assault|self[- ]harm|suicid\w*|child protection|safeguarding|harassment|bullying|missing child|abduct\w*|threat(?:en(?:ing|ed)?)?)\b/i,
  },
  {
    key: "legal_escalation",
    label: "Legal / regulatory notice",
    severity: "high",
    re: /\b(lawyer|attorney|advocate|lawsuit|legal action|court order|subpoena|police report|odpc|data protection commissioner|regulatory complaint|cease and desist|ombudsman)\b/i,
  },
  {
    key: "data_rights_request",
    label: "Data protection / privacy request",
    severity: "high",
    re: /\b(data breach|unauthorized disclosure|personal data|erasure request|right to be forgotten|subject access request|dsar|gdpr|dpa 2019|delete my data)\b/i,
  },
  {
    key: "medical_health",
    label: "Health / medical data",
    severity: "high",
    re: /\b(diagnosis|medical report|hospitali[sz]\w*|chronic illness|mental health|allergy|prescription|disability|medication|hiv|psychiatric|doctor'?s note)\b/i,
  },
  {
    key: "kenya_kra_pin",
    label: "KRA PIN / tax identifier",
    severity: "medium",
    re: /\b[AP]\d{9}[A-Z]\b/,
  },
  {
    key: "national_id",
    label: "National ID reference",
    severity: "medium",
    re: /\b(?:national\s+id|id\s*(?:no|number|#)|huduma|ssn|social\s+security)\s*[:#-]?\s*[A-Z0-9-]{6,14}\b/i,
  },
  {
    key: "passport_number",
    label: "Passport identifier",
    severity: "medium",
    re: /\bpassport\s*(?:no|number|#)?\s*[:#-]?\s*[A-Z0-9]{6,12}\b/i,
  },
  {
    key: "bank_account",
    label: "Bank / credential details",
    severity: "high",
    re: /\b(?:account\s*(?:no|number)|iban|swift|routing\s*(?:no|number)|mpesa\s*pin|password|otp|one[- ]time\s*password|cvv)\s*[:#=-]?\s*[A-Z0-9-]{3,24}\b/i,
  },
];

const SEVERITY_RANK: Record<SensitiveScanResult["highestSeverity"], number> = {
  none: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export function detectSensitiveContent(subject: string, body: string): SensitiveScanResult {
  const text = `${subject}\n${body}`;
  const flags: SensitiveFlag[] = [];

  for (const rule of KEYWORD_RULES) {
    if (rule.re.test(text)) {
      flags.push({ key: rule.key, label: rule.label, severity: rule.severity });
    }
  }

  // Payment card check using Luhn algorithm (minimizes false positives on ref numbers)
  const candidateCards = text.match(/(?:\d[ -]?){13,19}/g) ?? [];
  for (const raw of candidateCards) {
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      flags.push({ key: "payment_card", label: "Payment card number", severity: "critical" });
      break;
    }
  }

  let highestSeverity: SensitiveScanResult["highestSeverity"] = "none";
  for (const f of flags) {
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[highestSeverity]) {
      highestSeverity = f.severity;
    }
  }

  return {
    sensitive: flags.length > 0,
    flags,
    highestSeverity,
  };
}

/** Mask obvious sensitive tokens before displaying previews or logs. */
export function redactSensitiveTokens(text: string): string {
  return String(text ?? "")
    .replace(/\b[AP]\d{9}[A-Z]\b/g, "[TAX-ID]")
    .replace(/(?:\d[ -]?){13,19}/g, (m) => (luhnValid(m.replace(/\D/g, "")) ? "[CARD-REDACTED]" : m))
    .replace(/(\b(?:national\s+id|passport|account\s*(?:no|number)|password|otp|cvv)\s*[:#=-]?\s*)[A-Z0-9-]{3,24}\b/gi, "$1[REDACTED]");
}
