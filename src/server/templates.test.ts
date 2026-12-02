// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  OnchainSuiteServer,
  OnchainSuiteError,
  TemplateNotFoundError,
  TemplateVariableMissingError,
  type FetchLike,
} from "./index";
import { apiError, mockFetch, ok } from "./mock-fetch.test-helper";

const BASE = "https://api.onchainsuite.com/api/v1";
const client = (fn: FetchLike, opts: Record<string, unknown> = {}) =>
  new OnchainSuiteServer("sk_test_abc", { fetch: fn, ...opts });

const tpl = {
  id: "tpl_1",
  name: "Welcome",
  alias: "welcome",
  draft: { subject: "Hi {{ name }}", html: "<p>Hi {{ name }}</p>", text: null, variables: [{ name: "name", required: true }] },
  latest_version: null,
};

describe("templates", () => {
  it("create POSTs the content to /emails/templates", async () => {
    const m = mockFetch(ok(tpl, 201));
    const body = { name: "Welcome", alias: "welcome", subject: "Hi {{ name }}", html: "<p>Hi</p>", variables: [{ name: "name", required: true }] };
    await expect(client(m.fn).templates.create(body)).resolves.toEqual(tpl);
    expect(m.calls[0]).toMatchObject({ url: `${BASE}/emails/templates`, method: "POST", body });
  });

  it("create refuses a template with no name before calling the API", () => {
    const m = mockFetch();
    expect(() => client(m.fn).templates.create({ name: "", subject: "x" })).toThrow(/name/);
    expect(m.calls).toHaveLength(0);
  });

  it("list sends q, limit and cursor and returns the page", async () => {
    const m = mockFetch(ok({ data: [tpl], has_more: true, next_cursor: "c2" }));
    const page = await client(m.fn).templates.list({ q: "wel", limit: 5, cursor: "c1" });
    expect(m.calls[0].url).toBe(`${BASE}/emails/templates?limit=5&cursor=c1&q=wel`);
    expect(page).toEqual({ data: [tpl], has_more: true, next_cursor: "c2" });
  });

  it("listAll walks the cursor", async () => {
    const m = mockFetch(
      ok({ data: [tpl], has_more: true, next_cursor: "c2" }),
      ok({ data: [{ ...tpl, id: "tpl_2" }], has_more: false, next_cursor: null }),
    );
    const ids: string[] = [];
    for await (const t of client(m.fn).templates.listAll()) ids.push(t.id);
    expect(ids).toEqual(["tpl_1", "tpl_2"]);
    expect(m.calls[1].url).toContain("cursor=c2");
  });

  it("get, update, publish, versions, version and archive hit the right routes, alias encoded", async () => {
    const m = mockFetch(
      ok(tpl),
      ok(tpl),
      ok({ version: 1, subject: "Hi", published_at: "t" }),
      ok({ data: [{ version: 1, subject: "Hi" }] }),
      ok({ version: 1, subject: "Hi" }),
      ok({ id: "tpl_1", archived_at: "t" }),
    );
    const t = client(m.fn).templates;
    await t.get("we lcome");
    await t.update("welcome", { subject: "Hello" });
    await expect(t.publish("welcome")).resolves.toMatchObject({ version: 1 });
    await expect(t.versions("welcome")).resolves.toEqual([{ version: 1, subject: "Hi" }]);
    await t.version("welcome", 1);
    await t.archive("welcome");
    expect(m.calls.map((c) => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual([
      "GET /emails/templates/we%20lcome",
      "PATCH /emails/templates/welcome",
      "POST /emails/templates/welcome/publish",
      "GET /emails/templates/welcome/versions",
      "GET /emails/templates/welcome/versions/1",
      "DELETE /emails/templates/welcome",
    ]);
    expect(m.calls[1].body).toEqual({ subject: "Hello" });
  });

  it("versions accepts a bare array too", async () => {
    const m = mockFetch(ok([{ version: 2 }, { version: 1 }]));
    await expect(client(m.fn).templates.versions("w")).resolves.toHaveLength(2);
  });

  it("refuses an empty update and a bad version number", () => {
    const t = client(mockFetch().fn).templates;
    expect(() => t.update("w", {})).toThrow(/nothing to change/);
    expect(() => t.version("w", 0)).toThrow(/positive integer/);
    expect(() => t.get(" ")).toThrow(/template id or alias/);
  });

  it("validate POSTs variables and version and returns the preview", async () => {
    const preview = { subject: "Hi Ada", html: "<p>Hi Ada</p>", text: null, missing: [], unknown: ["x"], warnings: [] };
    const m = mockFetch(ok(preview));
    const res = await client(m.fn).templates.validate("welcome", { variables: { name: "Ada", x: 1 }, version: 2 });
    expect(res).toEqual(preview);
    expect(m.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/emails/templates/welcome/validate`, body: { variables: { name: "Ada", x: 1 }, version: 2 } });
  });

  it("validate is retried on a 5xx (it sends nothing), publish is not", async () => {
    vi.useFakeTimers();
    try {
      const m = mockFetch(apiError(502, "INTERNAL_ERROR"), ok({ subject: "s", html: null, text: null, missing: [], unknown: [], warnings: [] }));
      const p = client(m.fn).templates.validate("w");
      await vi.advanceTimersByTimeAsync(2000);
      await expect(p).resolves.toMatchObject({ subject: "s" });
      expect(m.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    const m2 = mockFetch(apiError(502, "INTERNAL_ERROR"), ok({}));
    await expect(client(m2.fn).templates.publish("w")).rejects.toBeInstanceOf(OnchainSuiteError);
    expect(m2.calls).toHaveLength(1);
  });

  it("an unknown template is a TemplateNotFoundError", async () => {
    const m = mockFetch(apiError(404, "TEMPLATE_NOT_FOUND"));
    const err = await client(m.fn).templates.get("nope").catch((e) => e);
    expect(err).toBeInstanceOf(TemplateNotFoundError);
    expect(err).toBeInstanceOf(OnchainSuiteError);
    expect(err.name).toBe("TemplateNotFoundError");
    expect(err.code).toBe("TEMPLATE_NOT_FOUND");
  });
});

describe("send by template", () => {
  it("passes template {id, version, variables} through and needs no html/text", async () => {
    const m = mockFetch(ok({ id: "em_1" }, 202));
    const params = {
      from: "Acme <hi@acme.xyz>",
      to: "ada@example.com",
      template: { id: "welcome", version: 3, variables: { name: "Ada" } },
    };
    await client(m.fn).emails.send(params);
    expect(m.calls[0].body).toEqual(params);
  });

  it("a missing required variable surfaces details.missing on a typed error", async () => {
    const m = mockFetch(apiError(422, "TEMPLATE_VARIABLE_MISSING", { missing: ["name"] }));
    const err = await client(m.fn)
      .emails.send({ from: "a@acme.xyz", to: "b@x.com", template: { id: "welcome" } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(TemplateVariableMissingError);
    expect(err.details).toEqual({ missing: ["name"] });
  });
});
