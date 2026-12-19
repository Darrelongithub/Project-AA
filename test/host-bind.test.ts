import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseHost } from "../src/config";

/**
 * `HOST` bind address: unset must keep the historic `0.0.0.0` default, an
 * explicit loopback value must be honoured (private staging behind an
 * on-host reverse proxy), and an explicitly empty/invalid value must be a
 * startup error — never a silent fallback to all interfaces.
 */
describe("parseHost", () => {
  it("defaults to 0.0.0.0 when HOST is unset", () => {
    expect(parseHost(undefined)).toBe("0.0.0.0");
  });

  it("accepts explicit IPv4 literals, trimming surrounding whitespace", () => {
    expect(parseHost("0.0.0.0")).toBe("0.0.0.0");
    expect(parseHost("127.0.0.1")).toBe("127.0.0.1");
    expect(parseHost("  127.0.0.1  ")).toBe("127.0.0.1");
    expect(parseHost("10.0.0.5")).toBe("10.0.0.5");
  });

  it("accepts IPv6 literals and localhost", () => {
    expect(parseHost("::1")).toBe("::1");
    expect(parseHost("::")).toBe("::");
    expect(parseHost("localhost")).toBe("localhost");
  });

  it("rejects an explicitly empty or whitespace-only HOST", () => {
    expect(() => parseHost("")).toThrow(/HOST is set but empty/);
    expect(() => parseHost("   ")).toThrow(/HOST is set but empty/);
  });

  it("rejects invalid bind addresses with a clear error", () => {
    expect(() => parseHost("999.1.1.1")).toThrow(/not a valid bind address/);
    expect(() => parseHost("256.0.0.1")).toThrow(/not a valid bind address/);
    expect(() => parseHost("not-an-ip!")).toThrow(/not a valid bind address/);
    expect(() => parseHost("127.0.0.1:8080")).toThrow(/not a valid bind address/);
    expect(() => parseHost("example.com")).toThrow(/not a valid bind address/);
  });
});

describe("loadConfig HOST wiring", () => {
  const originalHost = process.env.HOST;

  afterEach(() => {
    if (originalHost === undefined) delete process.env.HOST;
    else process.env.HOST = originalHost;
  });

  it("uses 0.0.0.0 when HOST is unset", () => {
    delete process.env.HOST;
    expect(loadConfig().host).toBe("0.0.0.0");
  });

  it("uses the configured loopback address for private staging", () => {
    process.env.HOST = "127.0.0.1";
    expect(loadConfig().host).toBe("127.0.0.1");
  });

  it("refuses to start on an invalid explicit HOST", () => {
    process.env.HOST = "999.1.1.1";
    expect(() => loadConfig()).toThrow(/HOST/);
    process.env.HOST = "";
    expect(() => loadConfig()).toThrow(/HOST is set but empty/);
  });
});
