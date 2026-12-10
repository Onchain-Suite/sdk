// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OnchainSuiteServer, createUserToken } from "./index";
import { mockFetch, ok } from "./mock-fetch.test-helper";

const client = (m: ReturnType<typeof mockFetch>) =>
  new OnchainSuiteServer("sk_test_abc", { fetch: m.fn, maxRetries: 0 });

describe("client.inapp", () => {
  it("track posts the event with a stamped time so retries dedupe", async () => {
    const m = mockFetch(ok({ accepted: true, deduplicated: false }));
    await client(m).inapp.track("user_1", "plan_upgraded", { traits: { plan: "pro" } });
    const call = m.calls[0];
    expect(call.method).toBe("POST");
    expect(call.url).toMatch(/\/inapp\/events$/);
    const body = call.body as Record<string, unknown>;
    expect(body).toMatchObject({ userId: "user_1", event: "plan_upgraded", traits: { plan: "pro" } });
    expect(typeof body.occurredAt).toBe("string");
  });

  it("setTraits, setSubscription and eraseUser hit the user routes, ID encoded", async () => {
    const m = mockFetch(ok({}), ok({ ok: true, subscribed: false }), ok({ erased: true }));
    const c = client(m);
    await c.inapp.setTraits("a/b", { plan: "pro", trial: null });
    await c.inapp.setSubscription("a/b", false);
    await c.inapp.eraseUser("a/b");
    expect(m.calls.map((x) => `${x.method} ${x.url.replace(/^.*\/api\/v1/, "")}`)).toEqual([
      "PATCH /inapp/users/a%2Fb/traits",
      "PUT /inapp/users/a%2Fb/subscription",
      "DELETE /inapp/users/a%2Fb",
    ]);
    expect(m.calls[1].body).toEqual({ subscribed: false });
  });

  it("push needs exactly one of userId or walletAddress", async () => {
    const m = mockFetch(ok({ ok: true }));
    const c = client(m);
    expect(() => c.inapp.push({ title: "t" } as never)).toThrow(/exactly one/);
    expect(() => c.inapp.push({ userId: "u", walletAddress: "0x1", title: "t" } as never)).toThrow(/exactly one/);
    await c.inapp.push({ userId: "u", title: "Hi", body: "there" });
    expect(m.calls[0].body).toEqual({ userId: "u", title: "Hi", body: "there" });
  });

  it("refuses an empty user ID before any request", async () => {
    const m = mockFetch();
    expect(() => client(m).inapp.track(" ", "e")).toThrow(/userId is required/);
  });
});

describe("createUserToken", () => {
  const secret = "uis_test_abc123";

  it("signs an HS256 JWT the API can verify: sub, iat, exp", async () => {
    const token = await createUserToken("user_1", secret, { expiresIn: 600 });
    const [h, p, s] = token.split(".");
    const expected = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
    expect(s).toBe(expected);
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims.sub).toBe("user_1");
    expect(claims.exp - claims.iat).toBe(600);
  });

  it("defaults to a one-hour token", async () => {
    const token = await createUserToken("u", secret);
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(claims.exp - claims.iat).toBe(3600);
  });

  it("refuses an API key where the signing secret belongs, and bad lifetimes", async () => {
    await expect(createUserToken("u", "sk_live_x")).rejects.toThrow(/user signing secret/);
    await expect(createUserToken("u", secret, { expiresIn: 0 })).rejects.toThrow(/expiresIn/);
    await expect(createUserToken("u", secret, { expiresIn: 60 * 60 * 24 * 31 })).rejects.toThrow(/expiresIn/);
  });
});
