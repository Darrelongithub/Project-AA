# Earlier WIP test failures

The original unreconciled WIP run had 18 failing tests. Those results do not
apply to the conflict-resolved candidate: the competing delivery scaffold was
removed and the newer shared-tenant implementation was preserved. On the
reconciled candidate, the full local suite reported 1044 passed, 1 skipped and
0 failed before adding `test/signup-migration.test.ts`. The skipped test needed
a Chromium executable, which was unavailable in the sandbox. See
`docs/implementation-note.md` for scope and outstanding work.
