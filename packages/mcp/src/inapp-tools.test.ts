import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./sdk";
import { createServer } from "./server";

type Call = { url: string; method: string; body?: any };

function mockFetch(...responses: unknown[]) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    const data = responses.shift();
    if (data === undefined) throw new Error(`unexpected request ${init.method} ${url}`);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ success: true, data }),
    };
  };
  return { fn, calls };
}

async function connect(fetch: FetchLike) {
  const server = createServer({ apiKey: "sk_test_abcdef123456", client: { fetch, maxRetries: 0 } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: any) => JSON.parse(r.content[0].text);
const path = (c: Call) => `${c.method} ${c.url.replace(/^.*\/api\/v1/, "")}`;

describe("in-app tools for web2 users", () => {
  it("track_event posts the event for the user", async () => {
    const m = mockFetch({ accepted: true });
    const c = await connect(m.fn);
    const r = await c.callTool({ name: "track_event", arguments: { user_id: "user_1", event: "plan_upgraded", traits: { plan: "pro" } } });
    expect(r.isError).toBeFalsy();
    expect(path(m.calls[0])).toBe("POST /inapp/events");
    expect(m.calls[0].body).toMatchObject({ userId: "user_1", event: "plan_upgraded", traits: { plan: "pro" } });
  });

  it("set_user_traits and set_user_subscription hit the user routes", async () => {
    const m = mockFetch({}, { ok: true, subscribed: false });
    const c = await connect(m.fn);
    await c.callTool({ name: "set_user_traits", arguments: { user_id: "u1", traits: { plan: null } } });
    await c.callTool({ name: "set_user_subscription", arguments: { user_id: "u1", subscribed: false } });
    expect(m.calls.map(path)).toEqual(["PATCH /inapp/users/u1/traits", "PUT /inapp/users/u1/subscription"]);
  });

  it("send_inapp previews first and sends only with the matching confirm_token", async () => {
    const m = mockFetch({ ok: true });
    const c = await connect(m.fn);
    const args = { user_id: "u1", title: "Hi", body: "there" };
    const preview = text(await c.callTool({ name: "send_inapp", arguments: args }));
    expect(preview.confirmation_required).toBe(true);
    expect(m.calls).toHaveLength(0);

    const changed = await c.callTool({ name: "send_inapp", arguments: { ...args, body: "else", confirm_token: preview.confirm_token } });
    expect(changed.isError).toBe(true);
    expect(text(changed).error.code).toBe("CONFIRMATION_MISMATCH");

    const fresh = text(await c.callTool({ name: "send_inapp", arguments: args }));
    await c.callTool({ name: "send_inapp", arguments: { ...args, confirm_token: fresh.confirm_token } });
    expect(path(m.calls[0])).toBe("POST /inapp/push");
    expect(m.calls[0].body).toMatchObject({ userId: "u1", title: "Hi", body: "there" });
  });

  it("send_inapp refuses both or neither recipient", async () => {
    const c = await connect(mockFetch().fn);
    const r = await c.callTool({ name: "send_inapp", arguments: { title: "t", body: "b" } });
    expect(text(r).error.code).toBe("INVALID_INPUT");
  });

  it("a send_inapp token cannot be reused", async () => {
    const m = mockFetch({ delivered: true });
    const c = await connect(m.fn);
    const message = { user_id: "u1", title: "t", body: "b" };
    const preview = text(await c.callTool({ name: "send_inapp", arguments: message }));
    expect(m.calls).toHaveLength(0);
    await c.callTool({ name: "send_inapp", arguments: { ...message, confirm_token: preview.confirm_token } });
    expect(m.calls).toHaveLength(1);
    const again = await c.callTool({ name: "send_inapp", arguments: { ...message, confirm_token: preview.confirm_token } });
    expect(text(again).error.code).toBe("CONFIRMATION_MISMATCH");
    expect(m.calls).toHaveLength(1);
  });

  it("offers no tool that erases a person", async () => {
    const c = await connect(mockFetch().fn);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).filter((n) => /erase|decrypt/.test(n))).toEqual([]);
  });

  it("labels the in-app writes as writes", async () => {
    const c = await connect(mockFetch().fn);
    const { tools } = await c.listTools();
    for (const name of ["track_event", "set_user_traits", "set_user_subscription", "send_inapp"]) {
      const t = tools.find((x) => x.name === name)!;
      expect(t.annotations?.readOnlyHint).toBe(false);
    }
    expect(tools.find((x) => x.name === "send_inapp")!.annotations?.destructiveHint).toBe(true);
  });
});
