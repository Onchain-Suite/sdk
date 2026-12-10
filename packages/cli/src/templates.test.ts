import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseVariable } from "./commands/templates";
import { apiError, harness, mockFetch, ok } from "./fakes.test-helper";

const env = { ONCHAINSUITE_API_KEY: "sk_test_abcdef123456" };
const BASE = "https://api.onchainsuite.com/api/v1";
const tpl = (over: Record<string, unknown> = {}) => ({
  id: "tpl_1", name: "Welcome", alias: "welcome", latest_version: 1,
  draft: { subject: "Hi {{ name }}", html: "<p>Hi {{ name }}</p>", text: "Hi {{ name }}", variables: [{ name: "name", required: true }] },
  ...over,
});

function writeManifest(dir: string, html = "<p>Hi {{ name }}</p>") {
  writeFileSync(join(dir, "welcome.html"), html);
  writeFileSync(join(dir, "welcome.txt"), "Hi {{ name }}");
  writeFileSync(join(dir, "welcome.json"), JSON.stringify({
    name: "Welcome", alias: "welcome", subject: "Hi {{ name }}", html_file: "welcome.html", text_file: "welcome.txt",
    variables: [{ name: "name", required: true }],
  }));
}

describe("templates push / pull", () => {
  it("push creates a template whose alias is new", async () => {
    const m = mockFetch(apiError(404, "TEMPLATE_NOT_FOUND"), ok(tpl({ latest_version: null }), 201));
    const h = harness({ fetch: m.fn, env });
    writeManifest(h.dir);
    expect(await h.run(["templates", "push", "welcome.json"])).toBe(0);
    expect(m.calls[1]).toMatchObject({ method: "POST", url: `${BASE}/emails/templates` });
    expect(m.calls[1].body).toEqual({
      name: "Welcome", alias: "welcome", subject: "Hi {{ name }}", html: "<p>Hi {{ name }}</p>", text: "Hi {{ name }}",
      variables: [{ name: "name", required: true }],
    });
    expect(h.stdout[0]).toContain("Created welcome");
  });

  it("push updates only when the draft differs, says which fields, and --publish publishes", async () => {
    const m = mockFetch(ok(tpl()), ok(tpl()), ok({ version: 2, subject: "Hi" }));
    const h = harness({ fetch: m.fn, env });
    writeManifest(h.dir, "<p>Hello {{ name }}</p>");
    expect(await h.run(["templates", "push", "welcome.json", "--publish"])).toBe(0);
    expect(m.calls.map((c) => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual([
      "GET /emails/templates/welcome",
      "PATCH /emails/templates/tpl_1",
      "POST /emails/templates/tpl_1/publish",
    ]);
    expect(h.stdout[0]).toContain("Updated draft of welcome: html");
    expect(h.stdout[0]).toContain("Published v2");
  });

  it("push of an unchanged draft makes no write; --dry-run never writes", async () => {
    const m = mockFetch(ok(tpl()), ok(tpl()));
    const h = harness({ fetch: m.fn, env });
    writeManifest(h.dir);
    expect(await h.run(["templates", "push", "welcome.json"])).toBe(0);
    expect(h.stdout[0]).toContain("already up to date");
    expect(await h.run(["templates", "push", "welcome.json", "--dry-run", "--json"])).toBe(0);
    expect(JSON.parse(h.stdout[1])).toMatchObject({ dry_run: true, action: "update", changes: [] });
    expect(m.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("push clears a body the manifest no longer has", async () => {
    const m = mockFetch(ok(tpl()), ok(tpl()));
    const h = harness({ fetch: m.fn, env });
    writeFileSync(join(h.dir, "welcome.html"), "<p>Hi {{ name }}</p>");
    writeFileSync(join(h.dir, "welcome.json"), JSON.stringify({
      name: "Welcome", alias: "welcome", subject: "Hi {{ name }}", html_file: "welcome.html", variables: [{ name: "name", required: true }],
    }));
    expect(await h.run(["templates", "push", "welcome.json"])).toBe(0);
    expect(m.calls[1].method).toBe("PATCH");
    expect(m.calls[1].body).toMatchObject({ html: "<p>Hi {{ name }}</p>", text: null });
    expect(h.stdout[0]).toContain("text");
  });

  it("pull writes a manifest that push reads back", async () => {
    const m = mockFetch(ok(tpl()));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["templates", "pull", "welcome", "--out", "emails"])).toBe(0);
    const manifest = JSON.parse(readFileSync(join(h.dir, "emails", "welcome.json"), "utf8"));
    expect(manifest).toEqual({
      name: "Welcome", subject: "Hi {{ name }}", alias: "welcome", html_file: "welcome.html", text_file: "welcome.txt",
      variables: [{ name: "name", required: true }],
    });
    expect(readFileSync(join(h.dir, "emails", "welcome.html"), "utf8")).toBe("<p>Hi {{ name }}</p>");
    expect(existsSync(join(h.dir, "emails", "welcome.txt"))).toBe(true);
  });
});

describe("templates validate / publish / versions / create / list / archive", () => {
  const preview = (over = {}) => ({ subject: "Hi Ada", html: "<p>Hi Ada</p>", text: "Hi Ada", missing: [], unknown: [], warnings: [], ...over });

  it("validate sends variables and exits 0 when nothing is missing", async () => {
    const m = mockFetch(ok(preview()));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["templates", "validate", "welcome", "--var", "name=Ada", "--version", "1"])).toBe(0);
    expect(m.calls[0].body).toEqual({ variables: { name: "Ada" }, version: 1 });
    expect(h.stdout[0]).toContain("Subject:  Hi Ada");
  });

  it("validate exits 1 on missing variables, and with --strict on warnings", async () => {
    const h1 = harness({ fetch: mockFetch(ok(preview({ missing: ["name"] }))).fn, env });
    expect(await h1.run(["templates", "validate", "welcome"])).toBe(1);
    expect(h1.stdout[0]).toContain("Missing:  name");
    const w = preview({ warnings: [{ code: "OTP_CODE_NOT_IN_SUBJECT", message: "The code is not in the subject" }] });
    const h2 = harness({ fetch: mockFetch(ok(w), ok(w)).fn, env });
    expect(await h2.run(["templates", "validate", "otp"])).toBe(0);
    expect(await h2.run(["templates", "validate", "otp", "--strict"])).toBe(1);
    expect(h2.stdout[0]).toContain("Warning:  The code is not in the subject");
  });

  it("publish and versions", async () => {
    const m = mockFetch(
      ok({ version: 3, subject: "s" }),
      ok({ data: [{ version: 3, subject: "s", published_at: "t3" }, { version: 2, subject: "s", published_at: "t2" }], has_more: true, next_cursor: "2" }),
    );
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["templates", "publish", "welcome"])).toBe(0);
    expect(h.stdout[0]).toContain("v3");
    expect(await h.run(["templates", "versions", "welcome"])).toBe(0);
    expect(h.stdout[1]).toMatch(/v3\s+t3/);
    expect(h.stdout[1]).toContain("--cursor 2");
  });

  it("create from flags with variable specs", async () => {
    const m = mockFetch(ok(tpl({ latest_version: null })));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["templates", "create", "--name", "Welcome", "--alias", "welcome", "--subject", "Hi", "--text", "Hi {{ name }}", "--variable", "name!", "--variable", "plan=free"])).toBe(0);
    expect(m.calls[0].body).toEqual({ name: "Welcome", alias: "welcome", subject: "Hi", text: "Hi {{ name }}", variables: [{ name: "name", required: true }, { name: "plan", default: "free" }] });
  });

  it("list, and archive needs --yes", async () => {
    const m = mockFetch(ok({ data: [tpl()], has_more: false, next_cursor: null }), ok({}));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["templates", "list", "--q", "wel"])).toBe(0);
    expect(m.calls[0].url).toBe(`${BASE}/emails/templates?q=wel`);
    expect(h.stdout[0]).toMatch(/welcome\s+tpl_1\s+Welcome\s+v1/);
    expect(await h.run(["templates", "archive", "welcome"])).toBe(2);
    expect(await h.run(["templates", "archive", "welcome", "--yes"])).toBe(0);
    expect(m.calls[1].method).toBe("DELETE");
  });

  it("a send_only key writing a template gets the API's 403 as exit 1", async () => {
    const h = harness({ fetch: mockFetch(apiError(403, "FORBIDDEN")).fn, env });
    expect(await h.run(["templates", "publish", "welcome"])).toBe(1);
  });

  it("parseVariable", () => {
    expect(parseVariable("name")).toEqual({ name: "name" });
    expect(parseVariable("name!")).toEqual({ name: "name", required: true });
    expect(parseVariable("plan=free")).toEqual({ name: "plan", default: "free" });
    expect(() => parseVariable("1bad")).toThrow();
    expect(() => parseVariable("a.b")).toThrow();
    expect(() => parseVariable("name!=there")).toThrow(/cannot have a default/);
  });
});
