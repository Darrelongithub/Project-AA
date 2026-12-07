# Security and reliability review — 2026-12-06

## Changes made

- Separated Google identity sign-in/account linking from the workspace Gmail connection. Identity login requests only `openid email profile`; it never stores or replaces Gmail refresh credentials.
- Replaced the shared OAuth state setting with short-lived, hashed transactions bound to an HttpOnly browser cookie. Transactions are purpose-scoped, optionally tied to the initiating staff ID, and consumed once inside a database transaction.
- Google sign-in now requires a verified Google identity whose immutable subject is already linked to an active staff account. Email/username matching and automatic staff creation were removed.
- Account linking now starts via a CSRF-protected POST, is bound to the initiating staff account, and rejects identity conflicts. Gmail callbacks require the initiating administrator session before they can exchange a code or save a refresh token.
- Added migration coverage for the OAuth transaction table on a legacy file-backed database, plus tests for browser binding, expiry, single-use state, linking/login authorization, and Gmail-token isolation.
- Updated Vitest to 4.1.12 to eliminate the audited development-tool dependency vulnerabilities; changed its config extension to `.mts` for native ESM compatibility.

## Verification

- `npm ci --ignore-scripts` and a source rebuild of `better-sqlite3` completed successfully.
- `npm run typecheck` and `npm run build` passed.
- `npm test`: 108 test files passed; 919 tests passed, 1 skipped.
- `npm audit --audit-level=moderate` and the production-only audit both report zero vulnerabilities.
- The full automated suite includes payment/billing lifecycle and autobilling retry coverage; no billing behavior was changed in this OAuth repair.

## Items not independently verified

- Google identity and Gmail authorization were exercised with mocked Google token/userinfo responses, not live Google credentials or a production OAuth client. Live consent, domain restrictions, redirect URI registration, and actual mailbox access still require an authorized deployment test.
- The responsive browser test is skipped because Chromium is not installed in this environment; other automated tests passed.
- `npm ci` reports deprecation notices for transitive packages (`prebuild-install`, `jpeg-exif`, `crypto-js`, and `node-domexception`). The current audit reports no known vulnerabilities. Replacing these dependency chains was not necessary for this repair and was not attempted because it could change native-build, PDF, or Google client behavior.
