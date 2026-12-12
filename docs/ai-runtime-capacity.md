# AI runtime capacity evidence (synthetic only)

## What was measured

The gateway has explicit request, input/output, spend, and global/per-organization concurrency limits. These values are server policy caps; this repository does not provide measured provider capacity or approved production budget values.

A local fake-provider run of:

```bash
npm run bench:ai-gateway -- --requests 200 --concurrency 16 --delay-ms 5
```

reported:

| Measurement | Result |
|---|---:|
| Submitted gateway requests | 200 |
| Configured concurrent dispatch cap | 16 |
| Fake provider calls / peak active calls | 16 / 16 |
| Completed operations | 16 |
| Metadata-only queued requests | 184 |
| Unexpected statuses | 0 |
| In-memory run elapsed | 98.89 ms |
| Submission rate (all 200 requests / elapsed) | 2,022.4 requests/s |

The timing is a single sandbox sample and varies by runtime/host. Repeat it with `--requests`, `--concurrency`, and `--delay-ms` to inspect the guard. `test/ai-runtime.test.ts` also asserts that a two-request workspace cap dispatches exactly two calls from twelve concurrent submissions and queues the other ten without storing input.

## Interpretation boundary

This is evidence that the in-process SQLite reservation path enforces a configured concurrency cap against a delayed **fake** executor. It is not a provider benchmark, a latency SLO, a production throughput claim, an invoice estimate, a tenant-capacity recommendation, or proof of multi-process coordination. The benchmark uses an in-memory SQLite database, one Node process, one synthetic tenant, tiny synthetic inputs, no PDF/OCR work, no external request, and no real provider limits/latency. Its request rate is not comparable to customer email volume.

Queued tasks contain only task/tenant/actor metadata and input byte count, not the input body. The current contract does not persist queued inputs for later replay and this benchmark does not drain a queue; an authorized caller must resubmit if policy permits. Do not describe queueing as guaranteed eventual completion.

## Evidence still required before setting production caps

1. Use an isolated staging host with the intended file-backed database, filesystem, Node build, backup/retention schedule, and process supervisor. Keep all external side effects disabled until the trial is approved.
2. Exercise the real chosen provider only through a private, approved test account and synthetic/pseudonymized material. Record actual request/response latency, provider throttling, request/token/image usage, cancellation semantics, cost units/currency, and invoice reconciliation.
3. Test increasing single-tenant and multi-tenant load, burst patterns, per-tenant fairness, multiple server processes (if deployment permits them), SQLite `SQLITE_BUSY` behavior, process restart, timeout/uncertain reconciliation, and provider outages.
4. Measure OCR/PDF CPU and memory separately from provider traffic, including maximum attachment size, page cap, Tesseract concurrency, rasterization with the optional native `canvas` dependency, and queue/retry behavior.
5. Capture queue depth, operation/attempt statuses, unknown-cost holds, provider invoices, database growth, backup/restore duration, CPU/RSS, and p95/p99 latency. Do not infer provider cost from request count alone.
6. Obtain written owner/provider/privacy approval for exact budgets, credit price, currencies, retention, fallback, alert thresholds, human escalation, and rollback criteria. Keep AI disabled until all gates are satisfied.

The primary measured output is in `npm run bench:ai-gateway`; it intentionally says `realProvider: false` and `externalNetwork: false`. Paid AI top-ups and payment fulfillment remain unavailable.
