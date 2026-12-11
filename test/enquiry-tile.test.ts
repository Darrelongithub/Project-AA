/**
 * The Cases page counts "an enquiry is waiting on us" from ONE query
 * (`Repo.enquiryApplicantIdsToday`) instead of one query per applicant. The
 * category list that drives it is organization vocabulary, so it has to stay
 * inside `EmailCategory`: it used to name `case_enquiry` (which no classifier,
 * rule or export produces) and omit `general_enquiry` (where ordinary
 * enquiries actually land) — so the tile read zero while mail sat in the queue.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { Repo } from "../src/db/repo";
import { openDb } from "../src/db/db";
import { configureTestOrganization } from "./helpers";
import type { EmailCategory } from "../src/types";

/** The five categories that describe a question rather than a submission. */
const ENQUIRY: EmailCategory[] = ["general_enquiry", "fee_enquiry", "follow_up", "complaint", "other"];
/** The three that describe material arriving: never an enquiry. */
const SUBMISSION: EmailCategory[] = ["application", "document_submission", "missing_document"];

function repoWithMail(categories: EmailCategory[]): { repo: Repo; byCategory: Map<EmailCategory, number> } {
  const repo = new Repo(openDb(":memory:"));
  configureTestOrganization(repo);
  const byCategory = new Map<EmailCategory, number>();
  categories.forEach((category, index) => {
    const applicantId = repo.createCase({
      emailAddress: `enquiry-${index}@example.test`,
      threadId: `t-enquiry-${index}`,
      organizationId: 1,
      caseTypeCode: "SERVICE_REQUEST",
    }).id;
    byCategory.set(category, applicantId);
    repo.insertEmail({
      applicant_id: applicantId,
      message_id: `m-${index}`,
      thread_id: `t-enquiry-${index}`,
      direction: "in",
      from_addr: `enquiry-${index}@example.test`,
      to_addr: "intake@example.test",
      subject: `Mail for ${category}`,
      body: "Please advise.",
      category,
      auto: 0,
      at: new Date().toISOString(),
    });
  });
  return { repo, byCategory };
}

describe("today's enquiry set", () => {
  let repo: Repo;
  let byCategory: Map<EmailCategory, number>;

  beforeEach(() => {
    ({ repo, byCategory } = repoWithMail([...ENQUIRY, ...SUBMISSION]));
  });

  it("counts exactly the enquiry categories, today", () => {
    const found = repo.enquiryApplicantIdsToday(new Date(Date.now() - 60_000).toISOString());
    for (const category of ENQUIRY) expect(found.has(byCategory.get(category)!), category).toBe(true);
    for (const category of SUBMISSION) expect(found.has(byCategory.get(category)!), category).toBe(false);
    expect(found.size).toBe(ENQUIRY.length);
  });

  it("leaves mail from an earlier day out of the count", () => {
    const yesterday = repo.createCase({ emailAddress: "old@example.test", threadId: "t-old", organizationId: 1, caseTypeCode: "SERVICE_REQUEST" }).id;
    repo.insertEmail({
      applicant_id: yesterday, message_id: "m-old", thread_id: "t-old", direction: "in",
      from_addr: "old@example.test", to_addr: "intake@example.test", subject: "Yesterday",
      body: "Please advise.", category: "general_enquiry", auto: 0,
      at: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
    });
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    expect(repo.enquiryApplicantIdsToday(startOfToday.toISOString()).has(yesterday)).toBe(false);
  });

  it("never treats our own outgoing reply as an enquiry at us", () => {
    const outbound = repo.createCase({ emailAddress: "out@example.test", threadId: "t-out", organizationId: 1, caseTypeCode: "SERVICE_REQUEST" }).id;
    repo.insertEmail({
      applicant_id: outbound, message_id: "m-out", thread_id: "t-out", direction: "out",
      from_addr: "desk@example.test", to_addr: "out@example.test", subject: "Our reply",
      body: "Here you are.", category: "general_enquiry", auto: 1, at: new Date().toISOString(),
    });
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    expect(repo.enquiryApplicantIdsToday(startOfToday.toISOString()).has(outbound)).toBe(false);
  });

  it("respects the staff member's case-type scope", () => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const scoped = repo.enquiryApplicantIdsToday(startOfToday.toISOString(), ["VENDOR_INTAKE"]);
    expect(scoped.size).toBe(0);
    expect(repo.enquiryApplicantIdsToday(startOfToday.toISOString(), null).size).toBe(ENQUIRY.length);
  });

  it("keeps enquiry counts inside the selected demo or live realm", () => {
    const isolated = new Repo(openDb(":memory:"));
    configureTestOrganization(isolated);
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const addEnquiry = (demo: number, suffix: string) => {
      const applicant = isolated.createCase({
        emailAddress: `${suffix}@example.test`,
        threadId: `t-${suffix}`,
        organizationId: 1,
        caseTypeCode: "SERVICE_REQUEST",
      });
      isolated.db.prepare("UPDATE applicants SET demo = ? WHERE id = ?").run(demo, applicant.id);
      isolated.insertEmail({
        applicant_id: applicant.id,
        message_id: `m-${suffix}`,
        thread_id: `t-${suffix}`,
        direction: "in",
        from_addr: `${suffix}@example.test`,
        to_addr: "intake@example.test",
        subject: "A question",
        body: "Please advise.",
        category: "general_enquiry",
        auto: 0,
        at: new Date().toISOString(),
      });
      return applicant.id;
    };

    const liveId = addEnquiry(0, "live");
    const demoId = addEnquiry(1, "demo");
    expect(isolated.enquiryApplicantIdsToday(start.toISOString(), null, 0)).toEqual(new Set([liveId]));
    expect(isolated.enquiryApplicantIdsToday(start.toISOString(), null, 1)).toEqual(new Set([demoId]));
    expect(isolated.stageCounts(0, null).enquiries).toBe(1);
    expect(isolated.stageCounts(1, null).enquiries).toBe(1);
    expect(isolated.unansweredCases(null, 0).map((row) => row.applicant.id)).toEqual([liveId]);
    expect(isolated.unansweredCases(null, 1).map((row) => row.applicant.id)).toEqual([demoId]);
    expect(isolated.categoryCounts(null, 0)).toEqual([{ category: "general_enquiry", n: 1 }]);
    expect(isolated.categoryCounts(null, 1)).toEqual([{ category: "general_enquiry", n: 1 }]);
  });
});
