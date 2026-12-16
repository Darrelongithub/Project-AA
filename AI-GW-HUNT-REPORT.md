# AI gateway / runtime bug-hunt report

**Branch:** `arena/a1e1c5bd-project-aa` (base `95f11f93`) · **Scope:** `src/ai/*`, `src/pipeline/adapters.ts`, deferred worker · **Mode:** read-only hunt — no `src/` changes.
**Repro harness:** `test/zz-hunt-scratch.test.ts` (probes P-A…P-P, fake providers only, no live calls). Run: `npx vitest run test/zz-hunt-scratch.test.ts` → **23/23 green**. `npx tsc --noEmit` → clean. Existing AI suite (`agent1-*`, `ai-runtime`, `ai-worker-liveness`, `ai-accounting`, `ai-contract-scenarios`, `ai-workflow-routes`, `ai-topups-*` = 11 files / 103 tests) → **all green**.

Severity = impact × reachability. Prior fixed findings in `BUG_SCAN.md`/`BUGS.md` are not re-reported.

---

## F1 — Durable blocking conditions burn the bounded attempt budget and destroy queued work; AI-off is mislabeled as a worker interruption

- **Severity:** Medium · **Status:** Confirmed (probes P-O, P-G)
- **Affected contract:** `docs/ai-runtime-contract.md` §Deferred work — "On replay it rechecks authorization, current policy/pricing versions, credits, workspace pause/suspension … before any provider dispatch" and "Safe pre-dispatch holds may be retried"; §Task contract — "Draft failure … insufficient credits … preserves intake".

**Repro (P-O, AI disabled after enqueue):** enqueue a `draft_reply` job with AI enabled; redeploy the policy with `enabled:false` (task table unchanged, `pricingVersion` unchanged — the flag is not part of the pricing hash); run 3 worker passes 60 s apart:

```
passes: [{queued,reason:deferred_worker_interrupted},
         {queued,reason:deferred_worker_interrupted},
         {needs_review,reason:deferred_attempts_exhausted}]
ciphertext: 0   providerCalls: 0
```

**Repro (P-G, workspace paused after enqueue):** same shape — 3 passes → `deferred_attempts_exhausted`, ciphertext purged; unpausing afterwards finds nothing to run.

**What happens:** `AiGateway.run` throws `AiGatewayDisabledError` (gateway.ts:326) before any dispatch; the worker's catch-all (deferred.ts:370-381) swallows it and requeues as **`deferred_worker_interrupted`** (wrong reason — it was a durable policy state, not an interruption). Every pass consumes one of the 3 attempts (`requeue`, deferred.ts:359-368, exponential backoff `min(60 s, 1 s·2^attempt)` — shorter than the default 30 s worker interval), so at the default interval the queued customer work reaches `deferred_attempts_exhausted` **within ~90 s** and `setJobState(..., purge=true)` deletes the ciphertext (deferred.ts:361-362, 372-380). When AI is re-enabled (or the workspace unpaused), the work is permanently gone; the only trace is a `needs_review` row in `/ai-usage`'s queued list (`queuedTasks` includes `needs_review`, gateway.ts:525-527), itself swept by `purgeExpired` at the 24 h `expires_at` (deferred.ts:240-245).

**Why this is a defect and not the pinned design:** the existing test *"bounds safe retries — never loops an unsafe job"* pins attempt exhaustion for **insufficient credits**, so the 3-attempt cap is intended *somewhere*. But pause and AI-off are durable conditions that cannot resolve by retrying; the code already has non-burning terminal holds for other durable conditions (`deferred_policy_changed`, `deferred_source_deleted`, `workspace_ai_paused` at enqueue time returns `held` without creating a job — probe P-F). The AI-off path additionally reports a factually wrong reason code. Suggested owner decision: park durable conditions (keep queued / needs_review with the true reason) instead of burning attempts + purging.

---

## F2 — Credits settle before the only durable draft write; a vanished source leaves a charge with no artifact and no product refund path

- **Severity:** Low–Medium · **Status:** Confirmed (probe P-N)
- **Affected contract:** ai-runtime-contract §Task contract — "Success writes only an approval-only outbox draft"; "One logical operation settles one customer reservation once".

**Repro (P-N):** `gateway.run(draft_reply)` succeeds (validated output, `finishSuccess` settles 2 credits, gateway.ts:516); the case is then deleted before `writeAiReplyDraft` runs (the two statements are not atomic across the source check):

```
write error: draft_source_deleted   used credits: 2   providerCalls: 1   (no outbox row)
```

`reply-draft.ts:194` throws `draft_source_deleted`; the operation is already `succeeded`, so `reconcile` refuses it (`Only a pending tenant-owned AI operation can be reconciled`, gateway.ts:584), and **`credits.refundSettled` (credits.ts:471) has zero callers anywhere in `src/`** — there is no product-level correction path; the charge stands.

**Reachability:** narrow — the window is the gap between `finishSuccess` and the write inside one HTTP request (or `applyOutput` in the worker), so it needs a concurrent case deletion (or a failing write). Note the crash-retry variant *does* recover: a retried request re-runs `writeAiReplyDraft` against `duplicate(succeeded)` and writes the draft with the original operation id — so the permanent-loss case requires the source to actually be gone.

---

## F3 — AI draft write keeps a pre-existing non-AI draft → two queued outbox drafts for one case

- **Severity:** Low · **Status:** Confirmed (probe P-M)
- **Affected contract:** ai-runtime-contract §Task contract — "Success writes only an approval-only outbox draft" / regeneration "replaces the held AI draft".

**Repro (P-M):** a deterministic template draft (`mode='queued'`, `source_ai_operation_id IS NULL`) exists; `writeAiReplyDraft` is then called with a fresh operation id:

```
outbox before: 1   after: 2
[{id:1, needs_approval:1, source_ai_operation_id:null,  body:"Template body"},
 {id:2, needs_approval:1, source_ai_operation_id:"op-without-prior-ai", body:"AI draft body"}]
```

**Cause:** `reply-draft.ts:197` deletes the prior draft only when `existing.source_ai_operation_id` is set and differs — a template/human draft is never replaced. `queuedOutbox` returns the newest row (`ORDER BY id DESC`, repo.ts:3504), so the approval UI shows the AI draft while the template draft stays queued indefinitely: it is counted in queued-draft stats (repo.ts:4817), resurfaces as "the draft" if the AI draft is discarded, and is never re-validated against current workflow/template rules. No send bypass (both require approval), no spend impact — a state-consistency/ operator-confusion issue in a normal sequence (pipeline creates a template draft → staff requests an AI draft).

---

## F4 — Deferred `compile_workflow` validates against references frozen at enqueue, not current tenant references

- **Severity:** Low · **Status:** Confirmed (probe P-L)
- **Affected contract:** ai-runtime-contract §Task contract — "Strict `workflow-rules-v1` schema and **current tenant references** are validated."

**Repro (P-L):** enqueue `compile_workflow` (with insufficient credits it queues via the same `gateway.run` the route uses); retire case type `VENDOR_INTAKE` mid-flight; grant credits; run the worker:

```
worker: {status:"completed", reason:"succeeded"}, providerCalls: 1
saved version 1 (audit validated=1) referencing the retired case type
validateWorkflowDefinition(vs current refs): ok:false  —  Rule 1: choose a real tenant-owned case type for "VENDOR_INTAKE"
activate → refused: WorkflowActivationError: workflow_wrong_tenant_reference
```

**Cause:** `references` ride inside the encrypted input (`workflow.ts:245` → stored at gateway.ts:704) and are the only refs the worker ever validates against (`deferred.ts:311-341`). The direct path validates against refs read at call time (workflow.ts:259-260); the replay path never re-reads them. **Bounded:** activation re-validates against *current* references and refuses (workflow-activation.ts:86-88), and the draft still requires admin review — but a durably saved draft version with a dead reference is produced and audits as `validated=1`.

---

## F5 — Second deactivate throws `activation_version_not_found`; the intended no-op guard is unreachable

- **Severity:** Low · **Status:** Confirmed (probe P-H3)
- **Affected contract:** ai-runtime-contract §Workflow — "activation, deactivation and rollback are explicit, audited, admin+publish_rules routes" with idempotency/replay semantics.

**Repro (P-H3):** activate v1, deactivate (fresh key, `expected_activeVersion:v1`) → ok; deactivate again (fresh key, `expected_activeVersion:null`):

```
WorkflowActivationError: activation_version_not_found
```

**Cause:** `workflow-activation.ts:68-75` — after the conflict check, `version = active` for a deactivate; when nothing is active, `!version` throws unconditionally at line 74, so the author's no-op guard at line 76 (`if (action === "deactivate" && !version) return;`) is dead code. State stays correct (already inactive), and a *concurrent* second deactivate is safely rejected by the `expected_active_version` conflict check — but an operator repeating a deactivation (or retrying after a confusing response) gets a misleading "version not found" error instead of idempotent success. Same-key replay of a successful activation/deactivation is refused 409 by design (conflict check precedes the in-txn replay check; pinned by `agent1-workflow-activation` "replayed approval keys"), so only the fresh-key repeat case is affected.

---

## F6 — Direct retry after a worker `needs_review` leaves a phantom queue row

- **Severity:** Info · **Status:** Confirmed (probe P-J)
- **Affected contract:** deferred work — queue rows are recovery metadata; `/ai-usage` queued list fidelity.

**Repro (P-J):** zero-credit enqueue → worker requeues to `needs_review` (0 calls, P-B); credits granted; a direct retry of the same idempotency key succeeds (new provider call). The old `ai_task_queue` row stays `needs_review` with `operation_id NULL` forever:

- the authorization-bind UPDATE only matches `status IN ('queued','running') AND operation_id IS NULL` (gateway.ts:410-411);
- `finishSuccess/finishNoResult` update only `ai_operations`;
- the row is visible in `queuedTasks` (`needs_review` is included, gateway.ts:526) as a job that will never run, until `purgeExpired` deletes it at its 24 h `expires_at`.

Bounded by retention and display-only (no cancel/reconcile route exists in `server.ts`), so impact is a stale row in the ops list.

---

## F7 — `reason_code` embeds raw error message text

- **Severity:** Info · **Status:** Confirmed (probe P-E)
- **Affected contract:** schema convention — `reason_code`/`last_error_code` are enumerated code columns.

**Repro (P-E):** tamper a stored ciphertext → job `needs_review` with

```
reason_code = "deferred_input_Stored secret failed authentication (tampered or wrong key)"  (sliced to 100)
```

**Cause:** deferred.ts:121-124 interpolates `error.message` into the code column. Today every producer of those messages is server code with fixed strings (secretbox), so this is cosmetic; any future error carrying tenant-influenced text would flow into a code column and into `/ai-usage` displays. The gate itself is correct (0 provider calls, ciphertext purged).

---

## Suspected (code-reading only, not reproduced)

- **S1 — `markUncertain` is not atomic across its writes.** `gateway.ts:927-933` + `credits.ts:420`: the credit release runs in its own `.immediate()` transaction, then four separate autocommit statements (operation → uncertain, credit reservation, budget reservation, queue row) follow. A crash between them leaves the operation `reserved/running` with credits already released. *Self-heal:* the next worker pass's `markStaleOperationsUncertain` (deferred.ts:223, cutoff = now − leaseMs = 5 min) converges it — **but only if a worker runs**; without any worker the op permanently occupies an in-flight budget slot (`assertBudgets` counts `reserved/running`).
- **S2 — activation optimistic check outside the write transaction.** `workflow-activation.ts:68-71` reads `activeVersion` and checks `expected_active_version` before the `apply.immediate()` transaction at line 93; `versions.activate` (workflow.ts:373-403) has no internal active-version check (only key replay). Two *processes* activating concurrently can both pass the check and last-writer-wins. Unreachable today (activation only happens in the single web process; JS serializes the check+txn in-process; the standalone worker never activates) — a real gap if activation is ever served from multiple processes.
- **S3 — credit-reservation expiry ties with the fallback deadline.** Reservation `expires_at = start + timeoutMs + 120_000` (gateway.ts:395); with `timeoutMs = 120_000` (the max) the primary attempt's deadline is also `start + 240_000`, so a concurrent `reserve`'s `expireReservationsInside` can release an in-flight reservation at the exact boundary → `finish*` then throws `reservation_not_active` and a successful dispatch is lost as `uncertain`. Requires a 2-minute primary attempt plus a concurrent call at that instant; smaller `timeoutMs` values are safe (`2×timeout < timeout+120 s`).
- **S4 — stale-operation sweep vs. a live dispatch when `leaseMs < 2×timeoutMs`.** `recoverStale` marks every op older than `leaseMs` as `worker_interrupted` (deferred.ts:223). Defaults are safe (lease 300 s > max run 240 s), but `leaseMs` is configurable down to 1 s (deferred.ts:73-74); with e.g. `leaseMs = 60_000` a slow two-attempt direct run can be swept mid-flight, after which `finishSuccess` throws `reservation_not_active` (credits already flipped to `uncertain`) and the caller gets an exception instead of the validated result. No double-charge; held credits require reconcile.

---

## Checked clean (probe-verified this session)

| Area | Evidence |
|---|---|
| Budget races: daily cap, inflight cap, concurrency | P-A/A2/A3 — daily cap holds ≤ limit; concurrency → exactly 1 dispatch + 2 queued; never exceeds cap |
| Credit reserve races | P-A4 — 5 parallel 2-credit calls on a 5-credit lot: available never negative, losers get `insufficient_credits`, total settled ≤ lot |
| Insufficient-credit paths never call providers | P-B (direct `held`, no enqueue), P-B2 (zero-credit enqueue → 0 calls) |
| `classify_intent` / `extract_unresolved_fields` boundary | P-B2 — worker forces `needs_review`/`deferred_output_requires_caller` before decrypt; 0 provider calls, no output applied |
| Worker overlap / lease claim | P-C — two workers, one job: exactly 1 provider call, other returns `idle` |
| Idempotency replay after success/timeout | duplicate key → `duplicate`, no second dispatch (code + `agent1-reply-deferred` timeout/uncertain tests) |
| Policy change mid-flight | P-D — prompt-version bump → `deferred_policy_changed`, 0 calls, ciphertext purged |
| Workspace pause / AI-off spend gates | P-F (direct `held`, no job created), P-O (0 calls — spend held; *burn behavior is F1*) |
| Output validation (abstain / injection / oversized) in deferred path | P-I — all `no_valid_result`, 0 outbox rows; valid draft → exactly 1 row |
| Cross-tenant isolation of credits/budget/queue | P-K — cross-org `credits.reserve` throws; org-scoped queries throughout |
| Grant-once per UTC month | P-P — approved terms + trial subscription: exactly 1 grant across repeated *and* racing `ensureIncludedCredits` and across gateway runs; expiry = next month start (`nextExpiryAt 2027-01-01`) |
| Activation gates: validation-at-activation, rollback with retired refs, conflict checks | P-H — activation/rollback against retired case type refused `workflow_wrong_tenant_reference`; live rules unchanged; `expected_active_version` conflict check verified |
| Tampered/expired ciphertext | P-E — `needs_review`, 0 calls, ciphertext purged |
| Deferred enqueue INSERT integrity | column/arg pairing of the 29-column INSERT verified programmatically (24 `?` + 5 literals) |
| In-process server worker + standalone `ai:worker` overlap | P-C + `ai-worker-liveness` suite — claim is atomic, no double dispatch |
| Tenant-prefixed vision cache | code: `org:{id}:{sha}` keys only |
| Gemini/Groq executors | read in full: strict output validation, retries disabled, `actualCostMinor:null` never proves a charge; allowlisted models only |
| `extractAttachment` org default | sole caller `pipeline/index.ts:576` always passes org — `organizationId ?? 1` unreachable |
| Non-gateway usage writer | `recordAiUsageCall` org-scoped; sweep/hold paths gated |

---

### Notes

- Scratch harness `test/zz-hunt-scratch.test.ts` is kept as repro evidence (23 probes, fake providers only); delete it if the repo should stay probe-free.
- No `src/` files were modified on this branch; only the scratch test and this report were added.
