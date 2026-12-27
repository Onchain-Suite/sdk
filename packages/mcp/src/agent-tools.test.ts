import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./sdk";
import { createServer } from "./server";

type Call = { url: string; method: string; headers: Record<string, string>; body?: any };

function mockFetch(...responses: Array<{ status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${init.method} ${url}`);
    const status = next.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      text: async () => JSON.stringify(next.body),
    };
  };
  return { fn, calls };
}
const ok = (data: unknown) => ({ body: { success: true, data } });
const BASE = "https://api.onchainsuite.com/api/v1";

async function connect(fetch: FetchLike) {
  const server = createServer({ apiKey: "sk_live_abcdef123456", client: { fetch, maxRetries: 0 } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const text = (r: any) => JSON.parse(r.content[0].text);
const run = (c: Client, name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });

describe("dashboard operations over MCP", () => {
  it("finds operations by area, level and words", async () => {
    const c = await connect(mockFetch().fn);
    const r = text(await run(c, "find_operations", { area: "campaigns", level: "send", search: "launch" }));
    expect(r.operations.map((o: any) => o.name)).toContain("campaigns.launch-campaign");
    expect(r.operations.every((o: any) => o.level === "send")).toBe(true);
  });

  it("describes an operation with the schemas its body references", async () => {
    const c = await connect(mockFetch().fn);
    const r = text(await run(c, "describe_operation", { name: "campaigns.create-campaign" }));
    expect(r.method).toBe("POST");
    expect(r.path).toBe("/campaigns");
    expect(Object.keys(r.schemas)).toContain("CreateCampaignDto");
  });

  it("runs a read and tags the request with the client name", async () => {
    const f = mockFetch(ok([{ id: "c1" }]));
    const c = await connect(f.fn);
    const r = await run(c, "run_read_operation", { name: "campaigns.get-campaign", params: { id: "c 1" } });
    expect(text(r)).toEqual([{ id: "c1" }]);
    expect(f.calls[0].url).toBe(`${BASE}/campaigns/c%201`);
    expect(f.calls[0].method).toBe("GET");
    expect(f.calls[0].headers["X-Agent-Client"]).toBe("onchainsuite-mcp");
  });

  it("refuses to run an operation through the wrong level's tool", async () => {
    const f = mockFetch();
    const c = await connect(f.fn);
    const r: any = await run(c, "run_write_operation", { name: "campaigns.launch-campaign", params: { id: "c1" } });
    expect(r.isError).toBe(true);
    expect(text(r).error.code).toBe("WRONG_RUN_TOOL");
    const r2: any = await run(c, "run_read_operation", { name: "campaigns.delete-campaign", params: { id: "c1" } });
    expect(text(r2).error.code).toBe("WRONG_RUN_TOOL");
    expect(f.calls).toHaveLength(0);
  });

  it("a send needs a preview, then the same arguments with the confirm token", async () => {
    const f = mockFetch(ok({ launched: true }));
    const c = await connect(f.fn);
    const args = { name: "campaigns.launch-campaign", params: { id: "c1" }, body: {} };
    const preview = text(await run(c, "run_send_operation", args));
    expect(preview.confirmation_required).toBe(true);
    expect(preview.request).toMatchObject({ method: "POST", path: "/campaigns/c1/launch" });
    expect(f.calls).toHaveLength(0);

    const other: any = await run(c, "run_send_operation", {
      ...args,
      params: { id: "c2" },
      confirm_token: preview.confirm_token,
    });
    expect(text(other).error.code).toBe("CONFIRMATION_MISMATCH");
    expect(f.calls).toHaveLength(0);

    const done = await run(c, "run_send_operation", { ...args, confirm_token: preview.confirm_token });
    expect(text(done)).toEqual({ launched: true });
    expect(f.calls).toHaveLength(1);

    // A token works once.
    const again: any = await run(c, "run_send_operation", { ...args, confirm_token: preview.confirm_token });
    expect(text(again).error.code).toBe("CONFIRMATION_MISMATCH");
  });

  it("passes the API's scope error through to the model", async () => {
    const f = mockFetch({
      status: 403,
      body: { success: false, error: { code: "AGENT_SCOPE_REQUIRED", message: "This key needs campaigns:write" } },
    });
    const c = await connect(f.fn);
    const r: any = await run(c, "run_write_operation", { name: "campaigns.create-campaign", body: { name: "x" } });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("AGENT_SCOPE_REQUIRED");
  });

  it("needs the write tool to confirm an intelligence action, and never repeats it", async () => {
    const m = mockFetch({ status: 503, body: { message: "down" } });
    const c = await connect(m.fn);
    const args = { name: "intelligence.meta-run-tool", body: { tool: "apply_play", args: { templateId: "t1", confirm: true } } };
    const refused = await run(c, "run_read_operation", args);
    expect(refused.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
    await run(c, "run_write_operation", args);
    expect(m.calls).toHaveLength(1);
  });

  it("still runs an intelligence read tool as a read", async () => {
    const m = mockFetch(ok({ rows: [] }));
    const c = await connect(m.fn);
    const r = await run(c, "run_read_operation", { name: "intelligence.meta-run-tool", body: { tool: "run_intelligence_sql", args: { query: "select 1" } } });
    expect(r.isError).not.toBe(true);
  });

  it("a deeply nested send preview is no bigger than the request", async () => {
    const c = await connect(mockFetch().fn);
    let body: unknown = Array(2000).fill(0);
    for (let i = 0; i < 300; i++) body = [body];
    const r: any = await run(c, "run_send_operation", { name: "campaigns.launch-campaign", params: { id: "c1" }, body });
    expect(text(r).confirmation_required).toBe(true);
    expect(r.content[0].text.length).toBeLessThan(JSON.stringify(body).length + 2000);
  });

  it.each([".", ".."])("refuses %s as a path parameter", async (id) => {
    const m = mockFetch();
    const c = await connect(m.fn);
    const r = await run(c, "run_read_operation", { name: "campaigns.get-campaign", params: { id } });
    expect(r.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
  });
});
