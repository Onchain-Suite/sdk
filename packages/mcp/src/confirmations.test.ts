import { describe, expect, it, vi } from "vitest";
import { CONFIRM_TTL_MS, MAX_PENDING, type PendingSends, rememberPreview, takeConfirmation } from "./confirmations";

describe("send confirmations", () => {
  it("works once, for the same call only", () => {
    const pending: PendingSends = new Map();
    const token = rememberPreview(pending, "send", { to: "a" });
    expect(takeConfirmation(pending, token, "send", { to: "b" })).toBe(false);
    expect(takeConfirmation(pending, token, "other", { to: "a" })).toBe(false);
    expect(takeConfirmation(pending, token, "send", { to: "a" })).toBe(true);
    expect(takeConfirmation(pending, token, "send", { to: "a" })).toBe(false);
  });

  it("expires", () => {
    vi.useFakeTimers();
    try {
      const pending: PendingSends = new Map();
      const token = rememberPreview(pending, "send", 1);
      vi.advanceTimersByTime(CONFIRM_TTL_MS + 1);
      expect(takeConfirmation(pending, token, "send", 1)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a bounded number of small entries, newest last", () => {
    const pending: PendingSends = new Map();
    const big = "x".repeat(100_000);
    let last = "";
    for (let i = 0; i < MAX_PENDING + 10; i++) last = rememberPreview(pending, "send", [i, big]);
    expect(pending.size).toBe(MAX_PENDING);
    expect(JSON.stringify([...pending]).length).toBeLessThan(20_000);
    expect(takeConfirmation(pending, last, "send", [MAX_PENDING + 9, big])).toBe(true);
  });
});
