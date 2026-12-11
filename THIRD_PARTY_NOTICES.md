# Third-party notices — activation work (work in progress)

Actual runtime dependencies are recorded, with exact installed versions, in
`package-lock.json`. This work adds no third-party runtime dependency.

- `googleapis` (the existing Google APIs Node client, `^182.0.0` in
  package.json; see lockfile) is distributed under Apache-2.0. Gmail API and
  its OAuth client are the intended provider transport.
- `better-sqlite3` (existing; `^11.3.0`) is MIT-licensed.
- Better Auth 1.7.30 (MIT) was installed **only** in an isolated compatibility
  spike, not added to this project or copied. Node 22 can load its ESM package
  through require/import; integration was not selected because replacing the
  established scrypt/session and membership model needs a complete migration,
  while running a second authoritative session system is unacceptable. ESM
  alone was not an observed incompatibility on Node 22.
- Chatwoot community core (MIT) was studied for mailbox ownership and delivery
  organization. No code or enterprise material was copied.
- Inbox Zero and Twenty were architectural references only; no code was copied.
  Their applicable AGPL/commercial or enterprise terms were not assumed to be
  MIT. Nodemailer was researched but not added; Gmail API remains the transport.

Consult each dependency's own license and the lockfile for the full dependency
notices and versions; this is not a complete software bill of materials.
