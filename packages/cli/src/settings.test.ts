import { describe, expect, it } from "vitest";
import { apiError, harness, mockFetch, ok } from "./fakes.test-helper";

const env = { ONCHAINSUITE_API_KEY: "sk_test_abcdef123456" };
const BASE = "https://api.onchainsuite.com/api/v1";

describe("settings", () => {
  it("get prints the retention", async () => {
    const m = mockFetch(ok({ body_retention_days: 30, log_retention_days: 365 }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["settings", "get"])).toBe(0);
    expect(m.calls[0].url).toBe(`${BASE}/emails/settings`);
    expect(h.stdout[0]).toContain("30 days");
  });

  it("set PATCHes the given fields", async () => {
    const m = mockFetch(ok({ body_retention_days: 7, log_retention_days: 90 }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["settings", "set", "--body-retention-days", "7", "--log-retention-days", "90", "--json"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "PATCH", body: { body_retention_days: 7, log_retention_days: 90 } });
    expect(JSON.parse(h.stdout[0])).toEqual({ body_retention_days: 7, log_retention_days: 90 });
  });

  it("refuses out-of-range values locally and an empty set", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["settings", "set", "--body-retention-days", "45"])).toBe(2);
    expect(await h.run(["settings", "set"])).toBe(2);
    expect(m.calls).toHaveLength(0);
  });

  it("an older API without the route is exit 1 with NOT_FOUND", async () => {
    const h = harness({ fetch: mockFetch(apiError(404, "NOT_FOUND")).fn, env });
    expect(await h.run(["settings", "get"])).toBe(1);
    expect(h.stderr[0]).toMatch(/NOT_FOUND/);
  });
});
