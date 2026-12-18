import { describe, expect, it } from "vitest";
import {
  canonicalDesktopOrigin,
  desktopMailboxStartPath,
  desktopVerifierChallenge,
  isSafeDesktopOrigin,
  parseDesktopMailboxStartPath,
  parseDesktopStartQuery,
} from "../src/util/desktop-auth";

const state = "a1".repeat(32);
const ticket = "b2".repeat(32);
const verifier = Buffer.alloc(32, 7).toString("base64url");
const challenge = desktopVerifierChallenge(verifier)!;
const base = { desktop: "1", desktop_state: state, desktop_challenge: challenge };

 describe("shared desktop return validators", () => {
  it("separates sign-in and mailbox start shapes and rejects duplicates/extras", () => {
    expect(parseDesktopStartQuery(base, "signin")).toEqual({ state, challenge });
    expect(parseDesktopStartQuery({ ...base, desktop_ticket: ticket }, "signin")).toBeNull();
    expect(parseDesktopStartQuery({ ...base, desktop_ticket: ticket }, "mailbox"))
      .toEqual({ state, challenge, ticket });
    expect(parseDesktopStartQuery(base, "mailbox")).toBeNull();
    expect(parseDesktopStartQuery({ ...base, desktop_ticket: ticket, extra: "1" }, "mailbox")).toBeNull();
    expect(parseDesktopStartQuery({ ...base, desktop_state: [state, state] }, "signin")).toBeNull();
    expect(parseDesktopStartQuery({ ...base, desktop_challenge: verifier }, "signin")).not.toBeNull();
    expect(parseDesktopStartQuery({ ...base, desktop_challenge: "bad" }, "signin")).toBeNull();
  });

  it("accepts only canonical origins and explicit loopback HTTP opt-in", () => {
    expect(canonicalDesktopOrigin("https://console.example.com")).toBe("https://console.example.com");
    expect(canonicalDesktopOrigin("https://console.example.com/")).toBeNull();
    expect(canonicalDesktopOrigin("https://console.example.com/path")).toBeNull();
    expect(canonicalDesktopOrigin("https://user@console.example.com")).toBeNull();
    expect(canonicalDesktopOrigin("HTTPS://CONSOLE.EXAMPLE.COM")).toBeNull();
    expect(isSafeDesktopOrigin("https://console.example.com")).toBe(true);
    expect(isSafeDesktopOrigin("http://localhost:8080")).toBe(false);
    expect(isSafeDesktopOrigin("http://localhost:8080", true)).toBe(true);
    expect(isSafeDesktopOrigin("http://127.0.0.1:8080", true)).toBe(true);
    expect(isSafeDesktopOrigin("http://[::1]:8080", true)).toBe(true);
    expect(isSafeDesktopOrigin("http://127.0.0.2:8080", true)).toBe(false);
    expect(isSafeDesktopOrigin("http://192.168.1.20:8080", true)).toBe(false);
    expect(isSafeDesktopOrigin("http://example.com", true)).toBe(false);
  });

  it("resumes only the exact canonical mailbox path after browser login", () => {
    const path = desktopMailboxStartPath({ state, challenge, ticket })!;
    expect(parseDesktopMailboxStartPath(path)).toBe(path);
    for (const bad of [
      "https://attacker.invalid/",
      "/",
      path.replace("desktop=1", "desktop=0"),
      path.replace("desktop_state", "state"),
      `${path}&desktop_ticket=${ticket}`,
      `${path}&verifier=${verifier}`,
      `${path}&next=https://attacker.invalid`,
      path.replace("desktop=1&desktop_state", "desktop_state"),
      path.replace("&desktop_challenge", "&desktop_state=" + state + "&desktop_challenge"),
      ` ${path}`,
    ]) expect(parseDesktopMailboxStartPath(bad)).toBeNull();
  });
});
