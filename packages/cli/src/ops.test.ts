import { describe, expect, it } from "vitest";
import { apiError, harness, mockFetch, ok } from "./fakes.test-helper";

const env = { ONCHAINSUITE_API_KEY: "sk_live_abcdef123456" };
const BASE = "https://api.onchainsuite.com/api/v1";

describe("dashboard operations", () => {
  it("ops lists operations, filtered", async () => {
    const h = harness({ env });
    expect(await h.run(["ops", "--area", "forms", "--json"])).toBe(0);
    const ops = JSON.parse(h.stdout[0]);
    expect(ops.length).toBeGreaterThan(3);
    expect(ops.every((o: any) => o.name.startsWith("forms."))).toBe(true);
  });

  it("ops describe shows one operation", async () => {
    const h = harness({ env });
    expect(await h.run(["ops", "describe", "campaigns.launch-campaign"])).toBe(0);
    expect(h.stdout[0]).toContain("POST /campaigns/:id/launch");
    expect(h.stdout[0]).toContain("--yes");
  });

  it("an area command fills path params from positionals and tags the client", async () => {
    const m = mockFetch(ok({ id: "c1", name: "Launch" }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["campaigns", "get-campaign", "c1", "--json"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "GET", url: `${BASE}/campaigns/c1` });
    expect(m.calls[0].headers["X-Agent-Client"]).toBe("onchainsuite-cli");
    expect(JSON.parse(h.stdout[0])).toEqual({ id: "c1", name: "Launch" });
  });

  it("run takes the full name, --query and --body", async () => {
    const m = mockFetch(ok({ id: "c9" }, 201));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["run", "campaigns.create-campaign", "--body", '{"name":"Q1"}', "--json"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/campaigns`, body: { name: "Q1" } });
    const m2 = mockFetch(ok([]));
    const h2 = harness({ fetch: m2.fn, env });
    expect(await h2.run(["run", "forms.list", "--query", "limit=5"])).toBe(0);
    expect(m2.calls[0].url).toBe(`${BASE}/forms?limit=5`);
  });

  it("a send refuses without --yes and sends nothing; --dry-run shows the request", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["campaigns", "launch-campaign", "c1", "--body", "{}"])).toBe(2);
    expect(h.stderr[0]).toContain("--yes");
    expect(await h.run(["campaigns", "launch-campaign", "c1", "--body", "{}", "--dry-run", "--json"])).toBe(0);
    expect(JSON.parse(h.stdout[0])).toMatchObject({ dry_run: true, method: "POST", path: "/campaigns/c1/launch" });
    expect(m.calls).toHaveLength(0);
  });

  it("a send with --yes goes out", async () => {
    const m = mockFetch(ok({ launched: true }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["campaigns", "launch-campaign", "c1", "--body", "{}", "--yes"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/campaigns/c1/launch` });
  });

  it("a delete needs --yes", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["forms", "remove", "f1"])).toBe(2);
    expect(m.calls).toHaveLength(0);
  });

  it("missing path params and unknown operations are usage errors", async () => {
    const h = harness({ env });
    expect(await h.run(["campaigns", "get-campaign"])).toBe(2);
    expect(h.stderr[0]).toContain("--param id=");
    expect(await h.run(["campaigns", "get-campain", "c1"])).toBe(2);
    expect(h.stderr[1]).toContain("unknown operation");
  });

  it("the API's scope refusal is exit 1 with its code", async () => {
    const h = harness({ fetch: mockFetch(apiError(403, "AGENT_SCOPE_REQUIRED")).fn, env });
    expect(await h.run(["campaigns", "list-campaigns"])).toBe(1);
    expect(h.stderr[0]).toContain("AGENT_SCOPE_REQUIRED");
  });
});
