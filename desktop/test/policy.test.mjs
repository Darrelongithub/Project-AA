import assert from "node:assert/strict";
import test from "node:test";
import { decideNavigation, isGoogleAuthUrl, isSignInUrl } from "../dist/policy.js";

const BACKEND = "http://localhost:8080";

test("backend-origin pages (including OAuth return URLs) stay in the window", () => {
  for (const url of [
    "http://localhost:8080/",
    "http://localhost:8080/login",
    "http://localhost:8080/auth/google/callback?code=x&state=y",
    "http://localhost:8080/settings/gmail/callback?code=x",
    "http://localhost:8080/settings",
  ]) {
    assert.equal(decideNavigation(url, BACKEND).action, "allow", url);
  }
});

test("only fixed backend OAuth entry points are marked for desktop handoff", () => {
  assert.equal(decideNavigation("http://localhost:8080/auth/google", BACKEND).action, "google-handoff");
  assert.equal(decideNavigation("http://localhost:8080/settings/gmail/connect", BACKEND).action, "google-handoff");
  assert.equal(decideNavigation("http://localhost:8080/auth/google/callback?code=x&state=y", BACKEND).action, "allow");
  assert.equal(decideNavigation("http://localhost:8080/settings/gmail/callback?code=x&state=y", BACKEND).action, "allow");
  assert.equal(decideNavigation("http://localhost:8080/login", BACKEND).action, "allow");
});

test("Google auth hosts hand off to the system browser", () => {
  const auth = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fauth%2Fgoogle%2Fcallback";
  assert.equal(isGoogleAuthUrl(auth), true);
  assert.equal(decideNavigation(auth, BACKEND).action, "google-handoff");
});

test("other http(s) origins open externally; mailto uses the system handler", () => {
  assert.equal(decideNavigation("https://example.com/help", BACKEND).action, "external");
  assert.equal(decideNavigation("https://support.google.com/a", BACKEND).action, "external");
  assert.equal(decideNavigation("mailto:staff@example.test", BACKEND).action, "external");
});

test("dangerous and local schemes are blocked", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "blob:http://localhost:8080/x", "not a url"]) {
    assert.equal(decideNavigation(url, BACKEND).action, "block", url);
  }
});

test("sign-in URL detection matches the web app's own redirect targets", () => {
  assert.equal(isSignInUrl("http://localhost:8080/login?msg=x", BACKEND), true);
  assert.equal(isSignInUrl("http://localhost:8080/setup", BACKEND), true);
  assert.equal(isSignInUrl("http://localhost:8080/", BACKEND), false);
  assert.equal(isSignInUrl("https://example.com/login", BACKEND), false);
});
