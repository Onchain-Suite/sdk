import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiError, harness, mockFetch, ok } from "./fakes.test-helper";

const KEY = "sk_test_0123456789abcdefXYZW";
const listOk = () => ok({ data: [], has_more: false, next_cursor: null });

describe("login", () => {
  it("asks without echo on a TTY, verifies the key, stores it in the keychain, never prints it", async () => {
    const m = mockFetch(listOk());
    const h = harness({ fetch: m.fn, tty: true, secret: KEY });
    expect(await h.run(["login"])).toBe(0);
    expect(m.calls[0].url).toBe("https://api.onchainsuite.com/api/v1/emails?limit=1");
    expect(m.calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(h.keychain!.items.get("default")).toBe(KEY);
    const printed = [...h.stdout, ...h.stderr].join("\n");
    expect(printed).not.toContain(KEY);
    expect(printed).toContain("sk_test_…XYZW");
    const cfg = readFileSync(join(h.dir, "config", "config.json"), "utf8");
    expect(cfg).not.toContain(KEY);
  });

  it("falls back to a 0600 file when there is no keychain, reading the key from piped stdin", async () => {
    const h = harness({ fetch: mockFetch(listOk()).fn, keychain: false, stdin: `${KEY}\n` });
    expect(await h.run(["login", "--profile", "ci", "--json"])).toBe(0);
    const path = join(h.dir, "config", "config.json");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.dir, "config")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(path, "utf8")).profiles.ci).toMatchObject({ storage: "file", api_key: KEY, environment: "test" });
    expect(JSON.parse(h.stdout[0])).toMatchObject({ profile: "ci", storage: "file", key_hint: "sk_test_…XYZW" });
    expect(h.stdout.join("")).not.toContain(KEY);
  });

  it("refuses something that is not a secret key (exit 2) and stores nothing", async () => {
    const h = harness({ tty: true, secret: "pk_live_abc" });
    expect(await h.run(["login"])).toBe(2);
    expect(h.stderr.join("")).toMatch(/sk_live_ or sk_test_/);
    expect(h.keychain!.items.size).toBe(0);
  });

  it("a key the API rejects is not stored (exit 1)", async () => {
    const h = harness({ fetch: mockFetch(apiError(401, "UNAUTHORIZED")).fn, tty: true, secret: KEY });
    expect(await h.run(["login"])).toBe(1);
    expect(h.stderr.join("")).toContain("UNAUTHORIZED");
    expect(h.keychain!.items.size).toBe(0);
  });

  it("--no-verify skips the request; --base-url is saved with the profile", async () => {
    const m = mockFetch(listOk());
    const h = harness({ fetch: m.fn, tty: true, secret: KEY });
    expect(await h.run(["login", "--no-verify", "--base-url", "https://staging-api.example/api/v1"])).toBe(0);
    expect(m.calls).toHaveLength(0);
    expect(await h.run(["emails", "list"])).toBe(0);
    expect(m.calls[0].url).toBe("https://staging-api.example/api/v1/emails");
  });
});

describe("key resolution, whoami, logout", () => {
  it("ONCHAINSUITE_API_KEY wins over the saved profile, and whoami never prints the key", async () => {
    const h = harness({ tty: true, secret: KEY, env: { ONCHAINSUITE_API_KEY: "sk_live_fromenv1234" } });
    await h.run(["login", "--no-verify"]);
    expect(await h.run(["whoami", "--json"])).toBe(0);
    const who = JSON.parse(h.stdout.at(-1)!);
    expect(who).toMatchObject({ source: "env", key_hint: "sk_live_…1234", environment: "live" });
    expect(h.stdout.join("")).not.toContain("fromenv");
  });

  it("logout removes the key from the keychain and the profile", async () => {
    const h = harness({ tty: true, secret: KEY });
    await h.run(["login", "--no-verify"]);
    expect(await h.run(["logout"])).toBe(0);
    expect(h.keychain!.items.size).toBe(0);
    expect(await h.run(["whoami"])).toBe(2);
  });
});
