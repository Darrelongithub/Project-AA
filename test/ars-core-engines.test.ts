import { describe, it, expect } from "vitest";
import { detectLanguage } from "../src/ai/language";
import { detectSensitiveContent, redactSensitiveTokens } from "../src/security/sensitive";
import { detectSpam, evaluateRoutingRules, normalizeEnquiryHash } from "../src/routing";
import { buildCalendarIcs, localDateTimeToUtcIso, nextRecurrenceIso, normalizeTimeZone, splitRecipients } from "../src/scheduling";
import { csvCellSafe, findDuplicateContacts, normalizeEmail, parseContactsCsv } from "../src/contacts/csv";
import { extractKnowledgeFileText, rankKnowledge, validateSafeExternalUrl } from "../src/knowledge";
import { executeWorkflowSteps, parseWorkflowSteps, WORKFLOW_TEMPLATES } from "../src/workflows/engine";
import {
  createUnsubscribeToken, generateApiKey, hashApiKey,
  INTEGRATION_REGISTRY, signWebhookPayload, verifyUnsubscribeToken,
} from "../src/integrations/registry";

describe("ARS core pure domain engines", () => {
  it("detects languages accurately with safe English default", () => {
    expect(detectLanguage("Habari, naomba maelezo kuhusu ada ya muhula na hati zinazohitajika.").code).toBe("sw");
    expect(detectLanguage("Bonjour, je voudrais des informations sur votre programme et les frais.").code).toBe("fr");
    expect(detectLanguage("Hola, necesito información sobre las fechas límite de inscripción.").code).toBe("es");
    expect(detectLanguage("Hello, could you please confirm the deadline for my application?").code).toBe("en");
    expect(detectLanguage("你好，请问申请截止日期是什么时候？").code).toBe("zh");
    expect(detectLanguage("مرحبا أريد معرفة موعد التسجيل والرسوم الدراسية").code).toBe("ar");
    expect(detectLanguage("").code).toBe("en");
  });

  it("detects sensitive PII/compliance content and redacts tokens", () => {
    const clean = detectSensitiveContent("Schedule question", "When does the office open on Monday?");
    expect(clean.sensitive).toBe(false);

    const flagged = detectSensitiveContent(
      "Confidential medical report",
      "National ID 12345678 and card 4111-1111-1111-1111 attached for refund."
    );
    expect(flagged.sensitive).toBe(true);
    expect(flagged.flags.length).toBeGreaterThanOrEqual(2);

    const redacted = redactSensitiveTokens("Call me with ID 12345678 or card 4111-1111-1111-1111");
    expect(redacted).not.toContain("4111-1111-1111-1111");
  });

  it("scores spam, hashes duplicates deterministically, and evaluates routing rules", () => {
    const benign = detectSpam("Document submission", "Please find my proof of address attached.", "parent@example.org");
    expect(benign.isSpam).toBe(false);

    const spam = detectSpam(
      "URGENT WINNER CLAIM NOW",
      "You are a lottery winner! Claim your FREE bitcoin crypto jackpot prize now! Visit http://a.example http://b.example http://c.example http://d.example http://e.example http://f.example",
      "promo@lottery.example"
    );
    expect(spam.isSpam).toBe(true);
    expect(spam.score).toBeGreaterThanOrEqual(0.6);

    const h1 = normalizeEnquiryHash("Parent@Example.ORG", "Re: Fee Balance", "Hello,  what is my fee balance?");
    const h2 = normalizeEnquiryHash("parent@example.org", "Fee Balance", "hello, what is my fee balance?");
    expect(h1).toBe(h2);

    const routed = evaluateRoutingRules([
      { id: 1, name: "Finance keyword", match_type: "keyword", pattern: "invoice,fee", department_id: 7, assign_to_staff_id: 3, priority_override: "high", category_override: null, escalate_after_hours: 12, position: 1, enabled: 1 },
    ], {
      fromAddress: "guardian@example.org",
      subject: "Question about invoice #44",
      body: "Checking on this term fee.",
      category: "general_enquiry",
      priority: "normal",
    });
    expect(routed.departmentId).toBe(7);
    expect(routed.assignToStaffId).toBe(3);
    expect(routed.priority).toBe("high");
    expect(routed.matchedRule?.id).toBe(1);
  });

  it("handles IANA timezones, DST/month-end recurrence, recipients, and ICS generation", () => {
    expect(normalizeTimeZone("Invalid/Zone", "Africa/Nairobi")).toBe("Africa/Nairobi");
    const utc = localDateTimeToUtcIso("2026-12-21", "09:00", "Africa/Nairobi");
    expect(utc).toBe("2026-12-21T06:00:00.000Z");

    const nextMonthly = nextRecurrenceIso("2026-01-31T06:00:00.000Z", "monthly", 1, "UTC");
    expect(nextMonthly).toBeTruthy();
    expect(nextMonthly!.startsWith("2026-02-28")).toBe(true);

    const expired = nextRecurrenceIso("2026-12-20T06:00:00.000Z", "daily", 1, "UTC", "2026-12-20T23:59:59.000Z");
    expect(expired).toBeNull();

    expect(splitRecipients("a@example.org, B@example.org; a@example.org")).toEqual(["a@example.org", "b@example.org"]);

    const ics = buildCalendarIcs("Demo Org", [{ uid: "u1", title: "Fee Reminder", description: "Term 1", startIso: "2026-12-21T06:00:00.000Z" }]);
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("SUMMARY:Fee Reminder");
    expect(ics).toContain("END:VCALENDAR");
  });

  it("parses RFC-4180 CSV, neutralizes spreadsheet formulas, and detects duplicate contacts", () => {
    expect(csvCellSafe("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(csvCellSafe("+254700000000")).toBe("'+254700000000");
    expect(normalizeEmail("  Jane.Doe@Example.ORG ")).toBe("jane.doe@example.org");

    const parsed = parseContactsCsv(
      'email,full_name,phone,category\n"alice@example.org","Alice, Wanjiku","+254 712 345 678","parent"\nbad-row,"No Email","",""\n"bob@example.org","Bob","+254712345678","parent"\n'
    );
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0].full_name).toBe("Alice, Wanjiku");
    expect(parsed.skipped).toHaveLength(1);

    const groups = findDuplicateContacts([
      { id: 1, email: "a@example.org", full_name: "Alice Wanjiku", phone: "+254712345678" },
      { id: 2, email: "b@example.org", full_name: "Alice W", phone: "0712345678" },
      { id: 3, email: "c@example.org", full_name: "Carol", phone: "+254799999999" },
    ]);
    expect(groups.length).toBeGreaterThanOrEqual(1);
    expect(groups[0].contacts.map((c) => c.id)).toEqual([1, 2]);
  });

  it("validates KB URLs against SSRF, extracts text, retrieves citations, and flags missing info", async () => {
    expect(validateSafeExternalUrl("http://127.0.0.1/secret").ok).toBe(false);
    expect(validateSafeExternalUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateSafeExternalUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateSafeExternalUrl("https://docs.example.org/handbook").ok).toBe(true);

    const txt = await extractKnowledgeFileText(Buffer.from("<h1>Policy</h1><p>Office hours are 8am to 5pm.</p>"), "hours.html", "text/html");
    expect(txt).toContain("Office hours are 8am to 5pm.");

    const docs = [
      { id: 10, title: "Office Hours Policy", category: "policy", department_id: 2, source_url: "", filename: "hours.html", content_text: "Standard office hours are Monday to Friday 8am to 5pm EAT.", version: 1, active: 1 },
      { id: 11, title: "Finance Secret", category: "finance", department_id: 9, source_url: "", filename: "fin.txt", content_text: "Tuition balance deadline is 15 January for term one.", version: 1, active: 1 },
    ];
    const hit = rankKnowledge("When are office hours?", docs, [], { departmentId: 2 });
    expect(hit.missingInfo).toBe(false);
    expect(hit.sources[0].title).toBe("Office Hours Policy");

    // Cross-department doc MUST NOT leak into department 2 retrieval; missing info flagged instead!
    const miss = rankKnowledge("What is the tuition balance deadline for term one?", docs, [], { departmentId: 2 });
    expect(miss.missingInfo).toBe(true);
    expect(miss.sources).toHaveLength(0);
  });

  it("evaluates visual workflows and templates safely without side effects", () => {
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.key === "enrolment_enquiry") ?? WORKFLOW_TEMPLATES[0];
    expect(parseWorkflowSteps(JSON.stringify(tpl.steps)).length).toBe(tpl.steps.length);

    const exec = executeWorkflowSteps(tpl.steps, {
      sender: "parent@example.org",
      subject: "Enrolment enquiry",
      body: "Please share requirements and fee structure.",
      category: "enrolment_enquiry",
      priority: "normal",
      hasAttachments: false,
      language: "en",
      sensitive: false,
      spam: false,
      confidence: 0.9,
    });
    expect(exec.status).toBe("completed");
    expect(exec.stepsLog.length).toBeGreaterThan(0);
  });

  it("supports connector registry, webhook signing, API key hashing, and signed unsubscribe tokens", () => {
    expect(INTEGRATION_REGISTRY.some((c) => c.key === "gmail" && c.status === "active")).toBe(true);
    expect(INTEGRATION_REGISTRY.some((c) => c.key === "whatsapp_business" && c.status === "roadmap")).toBe(true);

    const sig = signWebhookPayload("sec-123", "2026-12-20T00:00:00Z", '{"ok":true}');
    expect(sig).toMatch(/^[a-f0-9]{64}$/);

    const { rawKey, prefix, hash } = generateApiKey();
    expect(rawKey.startsWith("ars_")).toBe(true);
    expect(rawKey.startsWith(prefix)).toBe(true);
    expect(hashApiKey(rawKey)).toBe(hash);

    const token = createUnsubscribeToken(4, "Parent@Example.ORG");
    const verified = verifyUnsubscribeToken(token);
    expect(verified).toEqual({ organizationId: 4, email: "parent@example.org" });
    expect(verifyUnsubscribeToken(`${token}tampered`)).toBeNull();
  });
});
