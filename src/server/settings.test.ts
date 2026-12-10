// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ForbiddenError, OnchainSuiteServer, type FetchLike } from "./index";
import { apiError, mockFetch, ok } from "./mock-fetch.test-helper";

const client = (fn: FetchLike) => new OnchainSuiteServer("sk_test_abc", { fetch: fn, maxRetries: 0 });
const BASE = "https://api.onchainsuite.com/api/v1";

describe("settings", () => {
  it("get reads /emails/settings", async () => {
    const m = mockFetch(ok({ body_retention_days: 30, log_retention_days: 365 }));
    await expect(client(m.fn).settings.get()).resolves.toEqual({ body_retention_days: 30, log_retention_days: 365 });
    expect(m.calls[0]).toMatchObject({ method: "GET", url: `${BASE}/emails/settings` });
  });

  it("update PATCHes only the fields given", async () => {
    const m = mockFetch(ok({ body_retention_days: 7, log_retention_days: 365 }));
    await client(m.fn).settings.update({ body_retention_days: 7 });
    expect(m.calls[0]).toMatchObject({ method: "PATCH", body: { body_retention_days: 7 } });
  });

  it("update checks the ranges and refuses an empty change", () => {
    const s = client(mockFetch().fn).settings;
    expect(() => s.update({})).toThrow(/give/);
    expect(() => s.update({ body_retention_days: 31 })).toThrow(/1 to 30/);
    expect(() => s.update({ log_retention_days: 29 })).toThrow(/30 to 365/);
    expect(() => s.update({ body_retention_days: 1.5 })).toThrow(/whole number/);
  });

  it("a send_only key gets a ForbiddenError", async () => {
    const err = await client(mockFetch(apiError(403, "FORBIDDEN")).fn).settings.get().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
  });
});
