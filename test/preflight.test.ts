/**
 * Boot-time configuration checks. These are the failures that are otherwise
 * silent: an insecure cookie behind HTTPS, throttling collapsed to one IP, or
 * billing "enforced" with no provider key.
 */
import { describe, expect, it } from "vitest";
import { preflight } from "../src/util/preflight";

const codes = (env: NodeJS.ProcessEnv): string[] => preflight(env).map((finding) => finding.code);
const errors = (env: NodeJS.ProcessEnv): string[] =>
  preflight(env).filter((finding) => finding.level === "error").map((finding) => finding.code);

describe("preflight", () => {
  it("warns about every unsafe default on a bare deployment", () => {
    const found = codes({});
    expect(found).toContain("mock_mode");
    expect(found).toContain("cookie_insecure");
    expect(found).toContain("trust_proxy_off");
    expect(found).toContain("public_app_url_missing");
    expect(found).toContain("google_oauth_missing");
    expect(errors({})).toEqual([]);
  });

  it("accepts a fully configured live deployment", () => {
    const env = {
      MODE: "live", COOKIE_SECURE: "1", TRUST_PROXY: "1",
      PUBLIC_APP_URL: "https://cases.example.test",
      PAYSTACK_SECRET_KEY: "sk_test_x", BILLING_ENCRYPTION_KEY: "a".repeat(64),
      BILLING_ENFORCEMENT: "enforce", ARCHIVE_ENCRYPTION_KEY: "b".repeat(64),
      SECRETS_ENCRYPTION_KEY: "c".repeat(64), BACKUP_ENCRYPTION_KEY: "d".repeat(64),
      GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com", NODE_ENV: "test",
    };
    expect(errors(env)).toEqual([]);
    expect(codes(env)).toEqual([]);
  });

  it("refuses enforcement without a payment provider or encryption key", () => {
    const found = errors({ MODE: "live", BILLING_ENFORCEMENT: "enforce", BILLING_ENCRYPTION_KEY: "x" });
    expect(found).toContain("paystack_missing");
  });

  it("refuses enforcement over plain HTTP", () => {
    expect(errors({ MODE: "live", BILLING_ENFORCEMENT: "enforce", PAYSTACK_SECRET_KEY: "sk", BILLING_ENCRYPTION_KEY: "k" }))
      .toContain("enforce_without_https");
  });

  it("treats a non-HTTPS public origin as an error outside tests", () => {
    expect(errors({ PUBLIC_APP_URL: "http://cases.example.test", NODE_ENV: "production" }))
      .toContain("public_app_url_insecure");
    expect(errors({ PUBLIC_APP_URL: "https://user:pass@cases.example.test" }))
      .toContain("public_app_url_dirty");
  });
});
