import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./sdk";
import { createServer } from "./server";

type Call = { url: string; method: string; headers: Record<string, string>; body?: any };

function mockFetch(...responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${init.method} ${url}`);
    const status = next.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(next.headers ?? {}),
      text: async () => JSON.stringify(next.body),
    };
  };
  return { fn, calls };
}
const ok = (data: unknown) => ({ body: { success: true, data } });
const apiError = (status: number, code: string, details?: unknown) => ({
  status,
  body: { success: false, error: { code, message: `${code} happened`, details: { code, message: "m", details } }, meta: { requestId: "req_1" } },
});

const BASE = "https://api.onchainsuite.com/api/v1";

async function connect(fetch: FetchLike, apiKey = "sk_test_abcdef123456") {
  const server = createServer({ apiKey, client: { fetch, maxRetries: 0 } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: any) => JSON.parse(r.content[0].text);

describe("tool list", () => {
  it("exposes exactly the tools in the brief", async () => {
    const c = await connect(mockFetch().fn);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "cancel_email", "create_template", "get_email", "get_template", "list_emails", "list_templates",
        "publish_template", "send_email", "send_otp", "update_template", "validate_template",
        "find_operations", "describe_operation", "run_read_operation", "run_write_operation", "run_send_operation",
        "find_audience", "draft_campaign", "explain_performance", "recommend_next", "launch_campaign",
        "track_event", "set_user_traits", "set_user_subscription", "send_inapp", "erase_user",
      ].sort(),
    );
  });

  it("labels every write in its title, description and annotations, and every read as read-only", async () => {
    const c = await connect(mockFetch().fn);
    const { tools } = await c.listTools();
    const writes = [
      "send_email", "send_otp", "cancel_email", "create_template", "update_template", "publish_template",
      "run_write_operation", "run_send_operation", "draft_campaign", "launch_campaign",
      "track_event", "set_user_traits", "set_user_subscription", "send_inapp", "erase_user",
    ];
    for (const t of tools) {
      if (writes.includes(t.name)) {
        expect(t.title, t.name).toMatch(/^WRITE/);
        expect(t.description, t.name).toMatch(/^WRITE/);
        expect(t.annotations?.readOnlyHint, t.name).toBe(false);
      } else {
        expect(t.description, t.name).toMatch(/^READ-ONLY/);
        expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      }
    }
    for (const n of ["send_email", "send_otp", "publish_template", "cancel_email"]) {
      expect(tools.find((t) => t.name === n)!.annotations?.destructiveHint, n).toBe(true);
    }
  });

  it("says in the send tools whether the key is live or test", async () => {
    const test = (await (await connect(mockFetch().fn)).listTools()).tools.find((t) => t.name === "send_email")!;
    expect(test.description).toContain("TEST key");
    const live = (await (await connect(mockFetch().fn, "sk_live_abcdef123456")).listTools()).tools.find((t) => t.name === "send_email")!;
    expect(live.description).toContain("LIVE key");
  });
});

describe("tool calls", () => {
  it("send_email posts the body and the idempotency key", async () => {
    const m = mockFetch(ok({ id: "em_1" }));
    const c = await connect(m.fn);
    const r = await c.callTool({
      name: "send_email",
      arguments: { from: "a@acme.xyz", to: "b@x.com", template: { id: "welcome", variables: { name: "Ada" } }, idempotency_key: "k1" },
    });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toEqual({ id: "em_1" });
    expect(m.calls[0]).toMatchObject({ url: `${BASE}/emails`, method: "POST" });
    expect(m.calls[0].headers["Idempotency-Key"]).toBe("k1");
    expect(m.calls[0].body).toEqual({ from: "a@acme.xyz", to: "b@x.com", template: { id: "welcome", variables: { name: "Ada" } } });
  });

  it("send_email refuses an attachment path that is not https (no local or file:// paths)", async () => {
    const m = mockFetch();
    const c = await connect(m.fn);
    const r = await c.callTool({
      name: "send_email",
      arguments: { from: "a@acme.xyz", to: "b@x.com", subject: "s", text: "t", attachments: [{ filename: "id_rsa", path: "/Users/me/.ssh/id_rsa" }] },
    });
    expect(r.isError).toBe(true);
    const r2 = await c.callTool({
      name: "send_email",
      arguments: { from: "a@acme.xyz", to: "b@x.com", subject: "s", text: "t", attachments: [{ filename: "k", path: "file:///etc/passwd" }] },
    });
    expect(r2.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
  });

  it("send_otp posts to /emails/otp and validates the code shape", async () => {
    const m = mockFetch(ok({ id: "em_otp" }));
    const c = await connect(m.fn);
    const args = { from: "s@acme.xyz", to: "a@x.com", code: "794884", brand: "Acme", expires_in_minutes: 10, purpose: "sign_in" };
    expect(text(await c.callTool({ name: "send_otp", arguments: args }))).toEqual({ id: "em_otp" });
    expect(m.calls[0].url).toBe(`${BASE}/emails/otp`);
    expect(m.calls[0].body).toEqual(args);
    for (const over of [
      { code: "1" },
      { brand: "Acme 2026" },
      { expires_in_minutes: 1441 },
      { locale: "fr" },
      { link: "https://acme.xyz/v?c=794884" },
      { tags: { kind: "x" } },
    ]) {
      const bad = await c.callTool({ name: "send_otp", arguments: { ...args, ...over } });
      expect(bad.isError, JSON.stringify(over)).toBe(true);
    }
    expect(m.calls).toHaveLength(1);
  });

  it("read tools hit the right routes", async () => {
    const m = mockFetch(
      ok({ data: [], has_more: false, next_cursor: null }),
      ok({ id: "em_1" }),
      ok({ data: [], has_more: false, next_cursor: null }),
      ok({ id: "tpl_1" }),
      ok({ version: 2 }),
      ok({ subject: "s", html: null, text: "t", missing: [], unknown: [], warnings: [] }),
    );
    const c = await connect(m.fn);
    await c.callTool({ name: "list_emails", arguments: { status: "failed", limit: 5 } });
    await c.callTool({ name: "get_email", arguments: { id: "em_1" } });
    await c.callTool({ name: "list_templates", arguments: { q: "wel" } });
    await c.callTool({ name: "get_template", arguments: { id: "welcome" } });
    await c.callTool({ name: "get_template", arguments: { id: "welcome", version: 2 } });
    await c.callTool({ name: "validate_template", arguments: { id: "welcome", variables: { name: "Ada" } } });
    expect(m.calls.map((x) => `${x.method} ${x.url.slice(BASE.length)}`)).toEqual([
      "GET /emails?limit=5&status=failed",
      "GET /emails/em_1",
      "GET /emails/templates?q=wel",
      "GET /emails/templates/welcome",
      "GET /emails/templates/welcome/versions/2",
      "POST /emails/templates/welcome/validate",
    ]);
    expect(m.calls[5].body).toEqual({ variables: { name: "Ada" } });
  });

  it("template writes and cancel hit the right routes", async () => {
    const m = mockFetch(ok({ id: "tpl_1" }), ok({ id: "tpl_1" }), ok({ version: 1 }), ok({ id: "em_1", status: "canceled" }));
    const c = await connect(m.fn);
    await c.callTool({ name: "create_template", arguments: { name: "Welcome", alias: "welcome", subject: "Hi {{ name }}", text: "Hi", variables: [{ name: "name", required: true }] } });
    await c.callTool({ name: "update_template", arguments: { id: "welcome", subject: "Hello {{ name }}" } });
    await c.callTool({ name: "publish_template", arguments: { id: "welcome" } });
    await c.callTool({ name: "cancel_email", arguments: { id: "em_1" } });
    expect(m.calls.map((x) => `${x.method} ${x.url.slice(BASE.length)}`)).toEqual([
      "POST /emails/templates",
      "PATCH /emails/templates/welcome",
      "POST /emails/templates/welcome/publish",
      "POST /emails/em_1/cancel",
    ]);
    expect(m.calls[1].body).toEqual({ subject: "Hello {{ name }}" });
  });

  it("update_template can clear a body and the alias; a required variable with a default is refused", async () => {
    const m = mockFetch(ok({ id: "tpl_1" }));
    const c = await connect(m.fn);
    await c.callTool({ name: "update_template", arguments: { id: "welcome", alias: null, text: null } });
    expect(m.calls[0].body).toEqual({ alias: null, text: null });
    const bad = await c.callTool({ name: "create_template", arguments: { name: "W", subject: "s", variables: [{ name: "n", required: true, default: "x" }] } });
    expect(bad.isError).toBe(true);
    expect(m.calls).toHaveLength(1);
  });

  it("an API error comes back as isError with the code and a hint", async () => {
    const m = mockFetch(apiError(403, "FORBIDDEN"));
    const c = await connect(m.fn);
    const r = await c.callTool({ name: "publish_template", arguments: { id: "welcome" } });
    expect(r.isError).toBe(true);
    expect(text(r).error).toMatchObject({ code: "FORBIDDEN", status: 403, request_id: "req_1" });
    expect(text(r).error.hint).toMatch(/send_only/);
  });
});
