/**
 * Review-round hardening fixes — RED-first acceptance:
 *  persistent attachment choices · retention date boundary · shared
 *  Gmail sender forwarding extras · non-overlapping inbox poll ·
 *  regex-safe programme codes · transfer wording · export aggregates.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { GmailSender } from "../src/ingestion/sender";
import { retentionDue } from "../src/db/retention";
import { onceAtATime } from "../src/util/once";
import { inferProgramme, inferTransfer } from "../src/enrich";
import { configureTestOrganization } from "./helpers";

describe("attachment choices persist and are never resurrected", () => {
  it("a staff choice of 'none' survives a database re-open", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "attach-"));
    const file = path.join(dir, "mig.sqlite");
    try {
      const repo = new Repo(openDb(file));
      seedDefaults(repo);
      configureTestOrganization(repo);
      // Nothing ships bundled: the files that ride along are the
      // organization's OWN set, and a template starts with no attachments.
      const set = repo.createAttachmentSet(1, "Welcome pack");
      repo.addAttachmentSetFile(set.id, { filename: "welcome-pack.pdf", content: Buffer.from("%PDF-1.4\nwelcome\n") });
      const t = repo.getTemplate("docs_request", 1)!;
      expect(t.attach_pack).toBe("none");
      // staff attaches the organization's set…
      repo.upsertTemplate(t.key, t.name, t.subject, t.body, t.include_banner === 1, "Welcome pack", 1);
      expect(repo.getTemplate("docs_request", 1)?.attach_pack).toBe("Welcome pack");
      // …then deliberately turns attachments OFF again
      repo.upsertTemplate(t.key, t.name, t.subject, t.body, t.include_banner === 1, "none", 1);
      expect(repo.getTemplate("docs_request", 1)?.attach_pack).toBe("none");
      // re-open the same database (server restart) — the choice must stand
      const repo2 = new Repo(openDb(file));
      expect(repo2.getTemplate("docs_request", 1)?.attach_pack).toBe("none");
      const ack = repo2.getTemplate("ack_received", 1)!;
      repo2.upsertTemplate(ack.key, ack.name, ack.subject, ack.body, ack.include_banner === 1, "none", 1);
      const repo3 = new Repo(openDb(file));
      expect(repo3.getTemplate("ack_received", 1)?.attach_pack).toBe("none");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retention boundary", () => {
  const cutoff = "2026-09-19T01:00:00.000Z";
  it("never archives a case updated later on the same calendar day", () => {
    // SQLite 'datetime(now)' format vs ISO cutoff: 23:00 > 01:00 same day
    expect(retentionDue("2026-09-19 23:00:00", cutoff)).toBe(false);
    expect(retentionDue("2026-09-19 01:00:01", cutoff)).toBe(false);
  });
  it("archives a case strictly older than the cutoff", () => {
    expect(retentionDue("2026-09-19 00:59:59", cutoff)).toBe(true);
    expect(retentionDue("2026-09-18 12:00:00", cutoff)).toBe(true);
    expect(retentionDue("2024-01-01 00:00:00", cutoff)).toBe(true);
  });
});

describe("GmailSender forwards extras on every path", () => {
  it("attachments and banner reach the wire, through the tenant's own client", async () => {
    const calls: unknown[][] = [];
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    // The sender resolves the connection PER ORGANIZATION; the injected client
    // factory stands in for the real Gmail client built from those credentials.
    repo.saveMailConnection(1, {
      address: "intake@example.org", clientId: "cid", clientSecret: "csecret", refreshToken: "rt",
      lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    const sender = new GmailSender({
      repo,
      clientFor: () => ({ sendReply: async (...args: unknown[]) => { calls.push(args); } }),
    });
    const extras = {
      attachments: [{ filename: "RU Hostels List.pdf", mimeType: "application/pdf", content: Buffer.from("x") }],
      banner: { mime: "image/jpeg", base64: "QUJD" },
    };
    await sender.send("a@b.c", "s", "b", "t-1", extras, 1);
    expect(calls.length).toBe(1);
    expect(calls[0][4]).toEqual(extras); // extras MUST be forwarded
  });

  it("refuses to send for an organization with no connection", async () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    const sender = new GmailSender({ repo, clientFor: () => ({ sendReply: async () => { throw new Error("must not be called"); } }) });
    expect(sender.deliversFor(1)).toBe(false);
    await expect(sender.send("a@b.c", "s", "b", "t-1", undefined, 1)).rejects.toThrow(/not connected/i);
  });
});

describe("the inbox poll never overlaps itself", () => {
  it("a second tick while a pass is running is skipped, not stacked", async () => {
    let running = 0;
    let maxConcurrent = 0;
    let calls = 0;
    const guarded = onceAtATime(async () => {
      calls++;
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await new Promise((r) => setTimeout(r, 40));
      running--;
      return calls;
    });
    const results = await Promise.all([guarded(), guarded(), guarded()]);
    expect(maxConcurrent).toBe(1);
    // The wrapper must DISTINGUISH a completed pass from a skipped one —
    // callers report to humans off this shape.
    expect(results[0]).toEqual({ ran: true, result: 1 });
    expect(results.filter((r) => !r.ran && r.result === null).length).toBe(2); // overlapped ticks skipped
  });
});

describe("inferProgramme cannot be poisoned by regex metacharacters", () => {
  it("a code with dots matches only itself", () => {
    const progs = [{ code: "B.COM", name: "Bachelor of Commerce" }];
    expect(inferProgramme("apply to B.COM please", progs)).toBe("B.COM");
    expect(inferProgramme("BXCOM is not a code", progs)).toBeNull(); // '.' must not act as wildcard
  });
});

describe("transfer wording is recognised", () => {
  it("checklist phrasing and 'transfer into a course' both count", () => {
    expect(inferTransfer("my transfer letter is attached")).toBe(true);
    expect(inferTransfer("I wish to transfer into BCS this intake")).toBe(true);
    expect(inferTransfer("credit transfer from my previous university")).toBe(true);
  });
  it("money movement does not flip the case onto the transfer track", () => {
    expect(inferTransfer("I will transfer the fee by M-Pesa")).toBe(false);
    expect(inferTransfer("bank transfer of the application fee")).toBe(false);
  });
});

describe("export aggregates", () => {
  it("document counts and flag types come back in one query each", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    const a = repo.getOrCreateApplicant("agg@example.org", "t-agg");
    const b = repo.getOrCreateApplicant("agg2@example.org", "t-agg2");
    repo.insertDocument({
      applicant_id: a.id, document_type: "id", source_email_id: "e1", extraction_method: "pdf_text",
      extracted_text: "x", extracted_fields: {}, confidence: "high", confidence_score: 90,
      received_at: new Date().toISOString(), sha256: "h1", is_duplicate: false, extraction_note: "",
    });
    repo.syncFlags(a.id, [{ type: "identity_check", detail: "d" }]);
    const counts = repo.documentCountsByApplicant();
    const flags = repo.activeFlagTypesByApplicant();
    expect(counts.get(a.id)).toBe(1);
    expect(counts.get(b.id) ?? 0).toBe(0);
    expect(flags.get(a.id)).toContain("identity_check");
  });
});
