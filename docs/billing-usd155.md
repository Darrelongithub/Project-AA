# Billing: US$155 pricing supersession & USD enablement gate (2026-12-16)

**Status: documentation only. Code merged ≠ payments enabled.** This note records
the owner-approved pricing change and the Paystack account configuration that must
be completed by the owner BEFORE any live USD charge is attempted. No code in this
change flips an enablement flag, contacts Paystack, or accesses a Paystack account.

## 1. Pricing supersession note

| Effective | Plan price (new consents/checkouts) | Terms versions issued |
| --- | --- | --- |
| ≤ 2026-12-14 | KES 7,500 / workspace / month | `kes7500-*` (grandfathered) |
| 2026-12-15 → 2026-12-16 | KES 20,000 / workspace / month | `kes20000-*` (grandfathered) |
| 2026-12-16 (this change) | **USD 155 / workspace / month** (displayed explicitly as "USD 155 / month", never a bare "$155") | `usd155-monthly-trial-v1`, `usd155-monthly-card-update-v1`, `usd155-monthly-recovery-v1` |

- The USD 155 price applies to **new** consents/checkouts only.
- Grandfathered terms keep the consented amount **and currency**:
  `kes7500-*` → 750,000 minor KES, `kes20000-*` → 2,000,000 minor KES.
  Renewal charges, pending checkout intents and webhook verification for those
  versions continue to reconcile in KES at the consented amount. Unknown terms
  versions fail closed (no silent repricing).
- Mailbox allowances, usage limits, and `SUBSCRIPTION_PLAN.limits` values are
  unchanged by this note. This change adds only the owner-approved generic
  consumer disclosure; it makes no assertion about whether tax applies, any tax
  treatment, or any registration status. Kenyan tax confirmation remains a
  required pre-live gate below. The AI credit/top-up KES policy is unchanged.
- This note supersedes the price stated in `src/billing/plans.ts` comments dated
  2026-12-15. Historical documents (blueprints, hunt reports, receipts) are not
  rewritten; this file is the dated current-facing pointer.

## 2. USD card-verification amount decision

- **KES flows keep 300 minor ("KES 3")** — unchanged, refundable verification.
- **USD flows use `USD_CARD_VERIFICATION_MINOR = 200` ("USD 2").**
  Justification from official Paystack documentation:
  - The API reference's supported-currency table lists the **USD transaction
    minimum as $2.00**, available for Kenya and Nigeria
    ([Paystack API Reference — supported currency](https://paystack.com/docs/api/#supported-currency)).
  - The Recurring Charges guide states: "The minimum amount recommended for the
    first charge is NGN 50.00, GHS 0.10, ZAR 1.00, **KES 3.00, or USD 2.00**.
    Lower amounts aren't guaranteed to work on all card brands or banks", and
    that refunding the tokenization amount is standard practice
    ([Recurring Charges](https://paystack.com/docs/payments/recurring-charges/)).
  - USD 2.00 (= 200 minor) is therefore the documented safe floor for a USD
    card-verification/tokenization debit. Reusing 300 would mean USD 3.00, which
    is above the minimum but not the documented amount, so it is deliberately
    **not** used for USD flows.

## 3. USD enablement gate (owner checklist — NOT performed by this PR)

Paystack USD charging and settlement for a Kenya-based merchant is supported
**only when the merchant account is enabled for it**. Merging this code does not
enable anything. Before the first live USD checkout:

1. **Business activated** — the Paystack business is activated with compliance
   requirements fulfilled.
2. **International payments granted** — Dashboard → Settings → Preferences shows
   "Accept international payments" ticked; otherwise submit "Request international
   payments" and await Paystack's response (docs state within 48 working hours).
   Without it, foreign cards fail with "Merchant is not enabled for
   international transactions".
   ([Enabling international payments for your business](https://support.paystack.com/en/articles/2130690))
3. **USD settlement account added/confirmed** — Dashboard → Settings → Accounts
   (Payouts Accounts) → add a **USD bank account domiciled in a Kenyan bank**
   matching the business-type payout requirements; Paystack's reviews team
   confirms the account (docs: within 24 hours), after which USD is enabled as a
   currency. Only Kenya- and Nigeria-based businesses can accept USD and be paid
   out in USD.
   ([Getting your money / payouts](https://support.paystack.com/en/articles/2125314),
   [Enabling international payments](https://support.paystack.com/en/articles/2130690))
4. **Sandbox USD charge + settlement test** — in the Paystack test environment,
   run one full USD card checkout (initialize → pay with a test USD/international
   card → verify → webhook) and one `charge_authorization` USD renewal against a
   stored test authorization, then confirm the USD payout entry appears in the
   dashboard. Only after this passes should live keys be considered.
5. **Kenyan tax confirmation — REQUIRED before live payments** — the owner must
   confirm whether any tax applies to this subscription and what amount and
   handling must be disclosed, with an appropriate tax adviser or authority.
   The owner-approved consumer wording is a disclosure commitment only; this PR
   does not determine tax applicability, tax treatment, or registration status.
   Do not enable live payments until this confirmation is complete.

Remaining gate items belong to the owner; this PR performs none of them.

## 4. Official Paystack sources consulted

**Charging / API**

- [Paystack API Reference](https://paystack.com/docs/api/) — ISO 4217 currency
  codes; amounts in subunits; supported-currency table with **USD minimum $2.00
  (Kenya and Nigeria)** and **KES minimum Ksh 3.00 (Kenya)**.
- [Transactions API](https://paystack.com/docs/api/transaction/) —
  `POST /transaction/initialize` accepts a `currency` body parameter ("defaults
  to your integration currency"); `POST /transaction/charge_authorization`
  accepts `currency` ("Currency in which amount should be charged").
- [Recurring Charges](https://paystack.com/docs/payments/recurring-charges/) —
  recurring card charges work "for cards in all our markets"; recommended first
  (tokenization) charge minimums incl. **USD 2.00** and **KES 3.00**; refunding
  the tokenization amount is standard practice.
- No official source contradicts USD recurring authorization charges for Kenya;
  `currency` is a documented parameter on both charge endpoints and USD is a
  supported currency for Kenya.

**Settlement / payouts**

- [Enabling international payments for your business](https://support.paystack.com/en/articles/2130690)
  — Kenya can take international payments in **KES, USD**; only Kenya and Nigeria
  can accept USD and be paid out in USD; in Kenya you need a USD bank account
  domiciled in a Kenyan bank; international payments must be granted via Dashboard
  preferences.
- [Getting your money (payouts)](https://support.paystack.com/en/articles/2125314)
  — payout timelines: **USD (Nigeria and Kenya): T+2** (second working day);
  payout-account requirements per Kenyan business type; Starter Business lifetime
  collections limit for Kenya (KES 600,000) applies to USD collections unless
  upgraded to a Registered Business.
- [Paystack Kenya pricing](https://paystack.com/ke/pricing) — "You can charge
  international cards in KES or USD, and get settled in either currency";
  settled in two working days (T+2); "Is it possible to get settled in USD? Yes,
  you can get settled in USD into your Kenya-based USD-domiciled bank account."

**Fees (not applied by code; owner's unit economics)**

- Kenya: local card 2.9%; international card / USD 3.8% (both the pricing page
  and the international-payments article state **Kenya · USD: 3.8%**). KES
  international card charges are also 3.8%. No fee is computed or recorded by
  this codebase.

## 5. Operator discounts & pre-trial browsing (2026-12-20)

- **Pre-trial browsing:** a workspace that has never started a trial
  (`card_required`, no trial timestamp) may look around its own workspace
  read-only under billing enforcement — the 7-day trial clock still starts
  only at card verification, writes and `/api/*` stay gated, and processing
  still requires full access. The billing page offers the explicit choice
  ("Continue browsing" vs add-card-to-start). Trial-expired and
  payment-failed workspaces remain locked to billing recovery.
- **Operator discounts:** a platform admin can set a whole-percent discount
  (1–90%) on a workspace's USD plan price from the platform console
  (`organizations.plan_discount_percent`). The agreed charge is snapshotted
  onto the checkout attempt/subscription at consent
  (`monthly_amount_minor`/`monthly_currency`), so verification and renewals
  charge exactly what was consented; changing/clearing the discount updates
  the snapshot for future USD charges only. Grandfathered KES terms are
  never discounted or repriced, and the platform console shows each
  workspace's effective charge plus month-to-date processed-email usage.

## 6. What this PR does NOT do

- No live Paystack calls, no Paystack dashboard/account actions, no secrets.
- No enablement flag flips; `BILLING_ENFORCEMENT` and AI top-up flags untouched.
- No DB migration (terms versions are already-persisted strings).
- No limit, allowance, mailbox, or tax treatment changes; this PR adds only the
  generic consumer disclosure wording, and AI credits remain KES.
- **Rollback:** reverting the PR restores the KES plan lookup; already-issued
  `usd155-*` checkout intents would then **fail closed** against the KES plan
  (their USD intents can no longer be verified) and must be re-issued or
  reviewed manually.
