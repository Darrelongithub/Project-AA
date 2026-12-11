# Full suite failures — local checkpoint

Command: npm test (2026-12-09 UTC). 944 passed, 18 failed, 1 skipped; this candidate is incomplete.

```
 FAIL  test/compose-window.test.ts > the new-window composer > sends and records the outgoing mail with its attachment set
 FAIL  test/compose-window.test.ts > compose scoping > scoped staff only see and reach their own case types
 FAIL  test/pdf-hardening.test.ts > a partially read document never automates a reply > holds for a person when pages were not read, and sends when they were
 FAIL  test/ppr-p1-response-actions.test.ts > PPR P1-3: explicit response actions — approve gate + follow-up rung actions > queues "approve" replies behind the Approve automation permission (403 without it)
 FAIL  test/ppr-workflow-rules.test.ts > PPR P0-4: workflow rules — first-email behaviour as data > a complete request is acknowledged — drafted by default, sent only on explicit opt-in
 FAIL  test/review-pack.test.ts > outgoing mail records its attachments > send-pack records every attached file and the case page shows them
 FAIL  test/review-pack.test.ts > outgoing mail records its attachments > a held draft approved by staff carries its template's attachment set
 FAIL  test/review-pack.test.ts > outgoing mail records its attachments > manual template sends record their attachment set too
 FAIL  test/safe-by-default.test.ts > the global switch is a real kill switch > releasing the global switch is not enough — the category must be allowlisted
 FAIL  test/safe-by-default.test.ts > the global switch is a real kill switch > does not stop a person: staff Send works while the switch is off
 FAIL  test/safe-by-default.test.ts > uncertainty always reaches a person > a low-confidence label is held; the same label at confidence is not
 FAIL  test/sender-declares-delivery.test.ts > a sender that does not declare delivery > still sends when the sender states that it delivers
 FAIL  test/v3.test.ts > draft-first automation (features 16, 17) > send is only automatic once every gate is opened
 FAIL  test/v5.test.ts > web: cases, compose, settings slots > compose opens a ready-filled template and sending records it
 FAIL  test/web.test.ts > web console v3 > draft-first mode holds the reply and staff can approve it (features 16, 17)
 FAIL  test/web.test.ts > production-readiness pass > case draft UI hides INTERNAL boilerplate and refuses to send it
 FAIL  test/web.test.ts > QA audit regressions > a double-clicked template send goes out exactly once
 FAIL  test/web.test.ts > QA audit regressions > an email containing only the case reference gets a factual status reply — drafted unless the tenant opted in
```
