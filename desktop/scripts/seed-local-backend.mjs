// LOCAL PROOF seeder/assertions for a throwaway ARS backend (dev-only).
// Creates two SYNTHETIC accounts on a FRESH local backend (MODE=mock) via
// the real first-run setup + staff screens' HTTP contracts, then verifies
// sign-out, wrong-password refusal and second-account isolation. It never
// touches a hosted backend: it refuses any non-loopback base URL.
// Usage: ARS_PROOF_BASE=http://127.0.0.1:18080 node scripts/seed-local-backend.mjs
// Requires: the backend was just started against an EMPTY database.
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(process.env.ARS_PROOF_BASE ?? "http://127.0.0.1:18080")) {
  console.error("refusing non-loopback ARS_PROOF_BASE — local proof only");
  process.exit(2);
}
const BASE = process.env.ARS_PROOF_BASE ?? "http://127.0.0.1:18080";
const PA = "Local" + "Proof-A1-pass";
const PB = "Local" + "Proof-B2-pass";
let cookie = "";
async function call(method, path, body, expectRedirect = false) {
  const res = await fetch(BASE + path, {
    method,
    redirect: "manual",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  for (const sc of setCookies) {
    const pair = sc.split(";")[0];
    const name = pair.split("=")[0];
    const kept = cookie.split("; ").filter((c) => c && !c.startsWith(name + "="));
    if (!pair.endsWith("=")) kept.push(pair);
    cookie = kept.join("; ");
  }
  const text = await res.text();
  return { status: res.status, location: res.headers.get("location"), text };
}
const find = (html, re) => (html.match(re) ?? [])[1] ?? "";
const steps = [];
const step = (name, ok, detail) => { steps.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${detail}`); };

const health = await call("GET", "/healthz");
step("healthz", health.status === 200 && health.text.includes('"ok":true'), `HTTP ${health.status} ${health.text.trim()}`);

const rootAnon = await call("GET", "/");
step("anon root redirects to setup/login", rootAnon.status === 302, `HTTP ${rootAnon.status} -> ${rootAnon.location}`);

const setupPageRes = await call("GET", "/setup");
const setupToken = find(setupPageRes.text, /name="_setup" value="([a-f0-9]+)"/);
step("setup page + token", setupPageRes.status === 200 && Boolean(setupToken), `HTTP ${setupPageRes.status}`);

const setupPost = await call("POST", "/setup", {
  organization_name: "Local Proof Org", _setup: setupToken,
  display_name: "Proof Admin", username: "proof.admin",
  password: PA, confirm: PA,
});
step("first-run setup creates org+admin, sets sid", setupPost.status === 302 && cookie.includes("sid="), `HTTP ${setupPost.status} -> ${setupPost.location}; cookie has sid=${cookie.includes("sid=")}`);

const dashA = await call("GET", "/");
step("dashboard loads for account A", dashA.status === 200 && dashA.text.includes("Proof Admin") && dashA.text.includes("Local Proof Org"), `HTTP ${dashA.status}; shows Proof Admin + Local Proof Org`);
const csrf = find(dashA.text, /name="_csrf" value="([a-f0-9]+)"/);
step("dashboard carries CSRF token", Boolean(csrf), csrf ? "found" : "missing");

const addB = await call("POST", "/staff/add", {
  _csrf: csrf, username: "proof.second", display_name: "Second Person",
  password: PB, confirm: PB, role: "user",
});
step("admin creates second synthetic account", addB.status === 302 && (addB.location ?? "").includes("/staff"), `HTTP ${addB.status} -> ${addB.location}`);

const logout = await call("POST", "/logout", { _csrf: csrf });
const afterLogout = await call("GET", "/");
step("sign-out ends session (root redirects to login)", logout.status === 302 && afterLogout.status === 302 && (afterLogout.location ?? "").startsWith("/login"), `logout HTTP ${logout.status}; root HTTP ${afterLogout.status} -> ${afterLogout.location}`);

const badLoginPage = await call("GET", "/login");
const lcsrfBad = find(badLoginPage.text, /name="_lcsrf" value="([a-f0-9]+)"/);
const badLogin = await call("POST", "/login", { _lcsrf: lcsrfBad, username: "proof.second", password: "wrong" + "-pass-999" });
step("wrong password refused with plain message", badLogin.status === 401 && badLogin.text.includes("Invalid username or password"), `HTTP ${badLogin.status}`);

const loginPageB = await call("GET", "/login");
const lcsrfB = find(loginPageB.text, /name="_lcsrf" value="([a-f0-9]+)"/);
const loginB = await call("POST", "/login", { _lcsrf: lcsrfB, username: "proof.second", password: PB });
const dashB = await call("GET", "/");
step("second account signs in, sees own identity", loginB.status === 302 && dashB.status === 200 && dashB.text.includes("Second Person"), `login HTTP ${loginB.status}; dashboard HTTP ${dashB.status}`);
step("no first-account bleed in second session", !dashB.text.includes("Proof Admin"), dashB.text.includes("Proof Admin") ? "FOUND 'Proof Admin' (BLEED)" : "'Proof Admin' absent");

const failed = steps.filter((s) => !s.ok);
console.log(JSON.stringify({ base: BASE, mode: "mock (LOCAL PROOF, synthetic accounts)", passed: steps.length - failed.length, failed: failed.length }, null, 2));
process.exit(failed.length ? 1 : 0);
