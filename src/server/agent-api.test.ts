import { describe, expect, it } from "vitest";
import { AGENT_CATALOG, OnchainSuiteServer } from "./index";
import { mockFetch } from "./mock-fetch.test-helper";

const BASE = "https://api.onchainsuite.com/api/v1";
const ok = (data: unknown) => ({ body: { success: true, data } });

describe("agent API client", () => {
  it("the catalog has unique names and every level is read, write or send", () => {
    const names = AGENT_CATALOG.operations.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(200);
    for (const o of AGENT_CATALOG.operations) {
      expect(["read", "write", "send"]).toContain(o.level);
      expect(o.name.startsWith(`${o.area}.`)).toBe(true);
    }
  });

  it("names keep whole words after stripping the area (regression: egments, tats)", () => {
    const names = AGENT_CATALOG.operations.map((o) => o.name);
    expect(names).toContain("intelligence.segments-generate-rules");
    expect(names).toContain("campaigns.stats-summary");
    expect(names.filter((n) => /\.(egments|tats)-/.test(n))).toEqual([]);
  });

  it("only campaigns, automations and audience have send operations", () => {
    const sendAreas = new Set(AGENT_CATALOG.operations.filter((o) => o.level === "send").map((o) => o.area));
    expect([...sendAreas].sort()).toEqual(["audience", "automations", "campaigns"]);
  });

  it("every $ref in an operation resolves in the catalog's schemas", () => {
    const missing: string[] = [];
    const walk = (n: unknown): void => {
      if (!n || typeof n !== "object") return;
      for (const [k, v] of Object.entries(n)) {
        if (k === "$ref" && typeof v === "string") {
          const name = v.replace("#/schemas/", "");
          if (!AGENT_CATALOG.schemas[name]) missing.push(name);
        } else walk(v);
      }
    };
    walk(AGENT_CATALOG.operations);
    walk(AGENT_CATALOG.schemas);
    expect(missing).toEqual([]);
  });

  it("calls an operation with path, query and body, and names the client", async () => {
    const m = mockFetch(ok({ id: "g1" }));
    const os = new OnchainSuiteServer("sk_test_abc", { fetch: m.fn, agentClient: "my-agent" });
    await os.agent.call("campaigns.goals-create", { params: { campaignId: "c/1" }, body: { type: "click" } });
    expect(m.calls[0]).toMatchObject({
      method: "POST",
      url: `${BASE}/campaigns/c%2F1/goals`,
      body: { type: "click" },
    });
    expect(m.calls[0].headers["X-Agent-Client"]).toBe("my-agent");

    const m2 = mockFetch(ok([]));
    const os2 = new OnchainSuiteServer("sk_test_abc", { fetch: m2.fn });
    await os2.agent.call("forms.list", { query: { limit: 5 } });
    expect(m2.calls[0]).toMatchObject({ method: "GET", url: `${BASE}/forms?limit=5` });
    expect(m2.calls[0].headers["X-Agent-Client"]).toBeUndefined();
  });

  it("refuses unknown operations and missing path parameters without a request", async () => {
    const m = mockFetch();
    const os = new OnchainSuiteServer("sk_test_abc", { fetch: m.fn });
    await expect(os.agent.call("campaigns.nope")).rejects.toThrow(/unknown agent operation/);
    await expect(os.agent.call("campaigns.get-campaign")).rejects.toThrow(/path parameter "id"/);
    expect(m.calls).toHaveLength(0);
  });

  it("retries a read POST on a 5xx but never a send", async () => {
    const m = mockFetch({ status: 503, body: {} }, ok({ count: 3 }));
    const os = new OnchainSuiteServer("sk_test_abc", { fetch: m.fn, maxRetries: 1 });
    await os.agent.call("campaigns.estimate-audience", { params: { id: "c1" } });
    expect(m.calls).toHaveLength(2);

    const m2 = mockFetch({ status: 503, body: {} });
    const os2 = new OnchainSuiteServer("sk_test_abc", { fetch: m2.fn, maxRetries: 1 });
    await expect(os2.agent.call("campaigns.launch-campaign", { params: { id: "c1" }, body: {} })).rejects.toBeTruthy();
    expect(m2.calls).toHaveLength(1);
  });
});
