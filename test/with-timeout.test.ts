import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError, withTimeout } from "../src/util/withTimeout";

afterEach(() => vi.useRealTimers());

describe("shared withTimeout behavior", () => {
  it("returns a resolved value and clears its deadline timer", async () => {
    vi.useFakeTimers();

    await expect(withTimeout(Promise.resolve("done"), 500, "unit operation")).resolves.toBe("done");

    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the original rejection and clears its deadline timer", async () => {
    vi.useFakeTimers();
    const failure = new Error("service unavailable");

    await expect(withTimeout(Promise.reject(failure), 500, "unit operation")).rejects.toBe(failure);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the same typed timeout at the configured deadline", async () => {
    vi.useFakeTimers();
    const pending = withTimeout(new Promise<never>(() => undefined), 75, "shared operation");
    let thrown: unknown = undefined;
    const handled = pending.catch((error: unknown) => { thrown = error; });

    await vi.advanceTimersByTimeAsync(74);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(thrown).toBeInstanceOf(TimeoutError);
    expect(thrown).toMatchObject({
      name: "TimeoutError",
      code: "TIMEOUT",
      label: "shared operation",
      timeoutMs: 75,
      message: "shared operation timed out after 75ms",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

});
