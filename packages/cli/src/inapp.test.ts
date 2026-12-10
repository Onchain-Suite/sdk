import { describe, expect, it } from "vitest";
import { harness, mockFetch, ok } from "./fakes.test-helper";

const env = { ONCHAINSUITE_API_KEY: "sk_test_abcdef123456" };
const BASE = "https://api.onchainsuite.com/api/v1";

describe("inapp", () => {
  it("track posts the event with traits and payload", async () => {
    const m = mockFetch(ok({ accepted: true, deduplicated: false }));
    const h = harness({ fetch: m.fn, env });
    const code = await h.run([
      "inapp", "track", "user_1", "plan_upgraded", "--trait", "plan=pro", "--payload", '{"seats":5}',
    ]);
    expect(code).toBe(0);
    expect(m.calls[0].url).toBe(`${BASE}/inapp/events`);
    expect(m.calls[0].body).toMatchObject({
      userId: "user_1", event: "plan_upgraded", traits: { plan: "pro" }, payload: { seats: 5 },
    });
    expect(h.stdout[0]).toContain('Recorded "plan_upgraded"');
  });

  it("traits sets and unsets; unsubscribe opts out", async () => {
    const m = mockFetch(ok({}), ok({ ok: true, subscribed: false }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["inapp", "traits", "u1", "--trait", "plan=pro", "--unset", "trial"])).toBe(0);
    expect(await h.run(["inapp", "unsubscribe", "u1"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "PATCH", body: { traits: { plan: "pro", trial: null } } });
    expect(m.calls[1]).toMatchObject({ method: "PUT", body: { subscribed: false } });
  });

  it("push and erase refuse without --yes and send nothing", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["inapp", "push", "--user", "u1", "--title", "Hi", "--body", "there"])).toBe(2);
    expect(await h.run(["inapp", "erase", "u1"])).toBe(2);
    expect(await h.run(["inapp", "push", "--user", "u1", "--wallet", "0x1", "--title", "t", "--body", "b", "--yes"])).toBe(2);
    expect(m.calls).toHaveLength(0);
  });

  it("push --dry-run previews; --yes sends", async () => {
    const m = mockFetch(ok({ ok: true }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["inapp", "push", "--user", "u1", "--title", "Hi", "--body", "there", "--dry-run", "--json"])).toBe(0);
    expect(JSON.parse(h.stdout[0]).dry_run).toBe(true);
    expect(m.calls).toHaveLength(0);
    expect(await h.run(["inapp", "push", "--user", "u1", "--title", "Hi", "--body", "there", "--yes"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "POST", body: { userId: "u1", title: "Hi", body: "there" } });
  });

  it("erase --yes deletes", async () => {
    const m = mockFetch(ok({ erased: true }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["inapp", "erase", "u1", "--yes"])).toBe(0);
    expect(m.calls[0]).toMatchObject({ method: "DELETE", url: `${BASE}/inapp/users/u1` });
  });

  it("token signs locally with the signing secret and calls no API", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env: { ONCHAINSUITE_USER_SIGNING_SECRET: "uis_test_abc" } });
    expect(await h.run(["inapp", "token", "u1", "--expires-in", "60"])).toBe(0);
    const [, payload] = h.stdout[0].split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims.sub).toBe("u1");
    expect(claims.exp - claims.iat).toBe(60);
    expect(m.calls).toHaveLength(0);
  });
});
