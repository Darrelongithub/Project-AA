# Capacity and unit-economics plan

Status: **planning tool + one measured synthetic workload.** It is not a
production benchmark, an owner-approved price list, or a commitment to serve any
number of workspaces. Paid model runs and live payment evidence are **BLOCKED**.

Run the tools:

```bash
npm run bench:workload -- --split=both --config=all   # measured pipeline workload
npm run capacity:plan                                 # tables from that evidence
```

Generated evidence in this branch: `docs/workload-results-2026-12-12.json`,
`docs/capacity-results-2026-12-12.json`. Frozen inputs:
`src/bench/workload-spec.v1.json`, `docs/workload-objectives.v1.json`,
`docs/capacity-scenarios.v1.json`.

## 1. Measured basis (not extrapolated production capacity)

The held-out 400-message run used the **real pipeline**, a fake sender, local
PDF text extraction and local Tesseract OCR on a single 2-vCPU sandbox with one
file-backed SQLite database and 6 concurrent workers, restarting once mid-run.

| Measurement | Value |
| --- | ---: |
| Messages / cases / inbound rows | 400 / 288 / 400 |
| Critical fields exact | 111 of 112 documents (99.1%); 100% on native text PDFs |
| False parking / false intake / wrong case links | 0 / 0 / 0 |
| Unsupported reply claims / unsafe auto-sends | 0 / 0 (draft-first configuration) |
| Errors / SQLITE_BUSY / restarts handled | 0 / 0 / 1 |
| CPU | 96.0 ms per message (37.9 s user + 0.5 s system) |
| p50 / p95 / p99 latency | 16 / 2,783 / 3,949 ms |
| Throughput at concurrency 6 | 15.1 messages/s |
| SQLite file growth | 15.1 KiB per message |
| Peak RSS | 838 MiB (OCR worker dominant) |

Limits of this evidence: synthetic clean documents, two workspaces, one host,
one process, a favicon-free local OCR, no paid model, no live mailbox, no real
customer burst, and no multi-process or PostgreSQL run. The gateway benchmark
remains an in-memory reservation/load guard only; its requests/second must not
be quoted as capacity.

The one missed document was an unreadable local OCR result on a rendered scan
(`method=none`), kept for human review. The no-OCR negative control read only
native text PDFs (96/168 calibration, 64/112 held-out) and failed the proposed
field objective, which is why OCR worker sizing matters.

## 2. Scenario inputs and assumptions

All inputs below are **planning assumptions**, not measurements, quotes, or
approved commercial terms. The subscription remains KES 7,500 per workspace per
month (unchanged). Included AI credits, top-up prices and allowances are not
approved and are absent from the default revenue line.

| Input | Value used | Basis |
| --- | --- | --- |
| Profiles | low/base/high = 100/400/1,000 emails per workspace per month; 0.1/0.28/0.6 documents per email | Synthetic scenario, not observed customers |
| Burst | 20× the average hourly volume in one hour | Planning stress, not observed |
| Retention | 12 months of database growth | Planning assumption |
| Payment fees | 2.9% domestic card, 1.5% M-PESA, 3.8% international; 80/20 card/M-PESA mix | [Paystack Kenya fee page](https://support.paystack.com/en/articles/2130306) and [pricing](https://v4.paystack.com/ke/pricing?localeUpdate=true), accessed 2026-12-12. Percentages only; flat fees, tax and settlement timing are not modeled. |
| Provider estimate | `gemini-3.5-flash-lite` USD 0.30 / 2.50 per 1M input/output tokens; 1,200/120 classification tokens and 2,000/400 vision tokens; vision fallback on 20% of documents | [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing), accessed 2026-12-12. This is an **estimate**, not reported or billed usage; no model call was made. |
| Host | USD 12 / 24 / 48 per month for 1/2/4 vCPU planning tiers | Vendor-neutral planning placeholder, not a quote |
| Storage/backup | USD 0.02 per GB-month, 20% backup allowance | Planning assumption |
| Support / overhead | 15% / 10% of subscription revenue, with 30% and 50% support sensitivity | Planning assumption; no labor measurement |
| FX | KES 129 = USD 1 | Planning assumption; no FX quote fetched |
| Provider quota | Unknown | Gemini quotas are per project and vary by model, tier and account; verify in AI Studio. This plan does not assume a quota or create extra projects/accounts. |

## 3. Workspaces and workload (base profile)

From `capacity-results-2026-12-12.json`; provider USD is an estimate assuming a
paid model configuration, and contribution excludes salaries, tax, refunds,
bad debt and unspent-credit liability.

| Workspaces | Messages/mo | Docs/mo | CPU h/mo | Peak msg/h | Hosts | Storage+backup GB | Provider USD (est.) | Revenue KES | Expense KES | Contribution KES |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 400 | 112 | 0.01 | 12 | 1 | 0.2 | 0.30 | 750,000 | 208,738 | 541,262 |
| 5 | 2,000 | 560 | 0.05 | 56 | 1 | 0.8 | 1.50 | 3,750,000 | 1,037,493 | 2,712,507 |
| 10 | 4,000 | 1,120 | 0.11 | 112 | 1 | 1.6 | 3.00 | 7,500,000 | 2,074,988 | 5,425,012 |
| 20 | 8,000 | 2,240 | 0.21 | 223 | 1 | 3.3 | 6.00 | 15,000,000 | 4,146,879 | 10,853,121 |
| 50 | 20,000 | 5,600 | 0.53 | 556 | 1 | 8.1 | 14.99 | 37,500,000 | 10,365,649 | 27,134,351 |
| 100 | 40,000 | 11,200 | 1.07 | 1,112 | 1 | 16.3 | 29.98 | 75,000,000 | 20,725,105 | 54,274,895 |

At 30%/50% support assumptions, the 20-workspace base contribution falls to
KES 8,723,121 / 5,723,121; at 100 workspaces it is KES 43,624,895 / 28,624,895.
These are gross contributions before staffing, tax and credit liability.

**Interpretation.** CPU, storage and provider estimates are *not* the binding
constraint at these synthetic volumes. The constraints are:

1. **Architecture and operations.** A single process with one SQLite file and
   one OCR worker is the measured design. At 50–100 workspaces the tool marks a
   **PostgreSQL/coordinated-queue assessment required** before operating at that
   load. There is no claim that SQLite scales horizontally or across hosts.
2. **Human review.** 400 emails produced 320 queued drafts; every draft needs a
   person or an approved automation policy. Support/overhead is the largest
   modeled expense and is not measured.
3. **Memory.** The OCR worker dominated 838 MiB peak RSS. Tesseract throughput
   is serialized per worker; concurrency queues behind it. A 2 GB host is not a
   safe OCR host at this RSS; plan 4 GB per OCR process plus headroom.
4. **Provider quota.** Classification and vision calls are per project. The
   quota value is unknown here. Paid quota must be approved; creating extra
   Google accounts/projects to avoid a quota is prohibited.

## 4. Bursts and customer concentration

At 100 workspaces/high (100,000 emails/month, 60,000 documents), the 20× burst
is ~2,778 messages/hour (0.77 msg/s), still below the measured 15.1 msg/s
single-host throughput. That does **not** prove burst safety: OCR is serialized,
p95 is ~2.9 s, and one tenant can monopolize the queue. The run used two tenants
with a 70/30 split; it did not measure a hot tenant.

Concentration plan:

* Treat subscriber counts as scenario input only; one 20-workspace customer
  sending 50% of its volume in one hour is 5,600 messages in that hour in the
  base profile — a queue/worker-fairness problem, not a reason to upgrade every
  tenant.
* Bound the queue per tenant with fair workers; do not bypass limits by creating
  more organizations/accounts.
* Measure per-tenant p95 and drafts before making any commercial capacity
  promise. No such measurement exists yet.
* Claude is an optional benchmark comparison, not a required upgrade at 20
  subscribers.

## 5. Paid replacement capacity and uncertainty

The current base service includes processing/storage allowances and possibly
free AI credits (not approved, not in this model). Free capacity is a subsidy:
its provider, OCR and support cost appear as expense even when revenue is zero.
The plan models **paid replacement** by charging provider cost for every
estimated call and counting host/storage/support cost regardless of allowance.

Top-ups are prepaid credits, not recognized revenue without a matching service
cost: unspent credits remain a liability. The illustrative KES 300/1,000-credit
pack with 20% attach is shown in the JSON (`illustrativeTopupMinor`,
`contributionWithIllustrativeTopupMinor`) and is **not approved**. No customer
has bought it.

Uncertainty is material: one synthetic corpus, one host, no live provider
billing, unknown quota, no real payment fees beyond headline percentages, no
support labor measurement, and no refund/chargeback experience. Re-run after a
PostgreSQL/coordinated-queue assessment, a real OCR worker benchmark on the
target host, and an approved test-mode provider invoice.

## 6. Trigger → action → runbook

| Trigger (measured or observed) | Action | Runbook |
| --- | --- | --- |
| Provider RPD/RPM/TPM headroom below 20% | Stop non-essential paid dispatch, bound queue, request approved paid quota or an approved model/config change | `docs/AI-USAGE-CONTRACT.md` §9; never open extra accounts to evade quota |
| OCR queue age or p95 rising; RSS near host limit | Reduce OCR concurrency, isolate bounded OCR workers, keep mail queued and visible | Restart worker; verify `extraction_provenance` method/`none` counts; no silent drop |
| SQLITE_BUSY, multi-process need, or >20 workspaces | Measure, then assess PostgreSQL and a coordinated claim/queue; do not run uncoordinated SQLite writers | Record assessment before migration; no horizontal SQLite claim |
| Storage/backup over plan | Move attachments to encrypted object storage with lifecycle and restore drill | `docs/saas-operations-runbook.md`; verify restore, do not delete journal |
| Payment reconciliation failure | Preserve evidence, hold spending, verify scoped refund/dispute lists | `docs/AI-USAGE-CONTRACT.md` §6; `npm run ai:credits -- inspect` |
| Unknown provider cost / aged hold | Do not zero it; reconcile with a ticket | `npm run ai:credits -- resolve <file> --apply` |
| Human review backlog | Add staff or approved automation; do not auto-approve to clear the queue | Revisit policy with owner |

## 7. What must be approved before any commercial commitment

Owner sign-off on allowances, top-up prices, expiry, refund/consumed-credit
policy, support staffing and target margins; provider/legal approval; Agent1
gateway semantics and Agent3 mailbox integration acceptance; and a test-mode
payment reconciliation run. Until then this document is an engineering
planning tool, not a launch plan.
