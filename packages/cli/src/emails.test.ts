import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiError, harness, mockFetch, ok } from "./fakes.test-helper";

const env = { ONCHAINSUITE_API_KEY: "sk_test_abcdef123456" };
const BASE = "https://api.onchainsuite.com/api/v1";

describe("emails send", () => {
  it("builds the request from flags", async () => {
    const m = mockFetch(ok({ id: "em_1" }, 202));
    const h = harness({ fetch: m.fn, env });
    const code = await h.run([
      "emails", "send", "--from", "Acme <hi@acme.xyz>", "--to", "a@x.com", "--to", "b@x.com",
      "--subject", "Hi", "--text", "yo", "--tag", "kind=receipt", "--header", "X-Order: 42",
      "--idempotency-key", "order-42",
    ]);
    expect(code).toBe(0);
    expect(m.calls[0]).toMatchObject({ url: `${BASE}/emails`, method: "POST" });
    expect(m.calls[0].headers["Idempotency-Key"]).toBe("order-42");
    expect(m.calls[0].body).toEqual({
      from: "Acme <hi@acme.xyz>", to: ["a@x.com", "b@x.com"], subject: "Hi", text: "yo",
      tags: [{ name: "kind", value: "receipt" }], headers: { "X-Order": "42" },
    });
    expect(h.stdout[0]).toBe("Accepted em_1");
  });

  it("sends by template with variables and attaches a file", async () => {
    const m = mockFetch(ok({ id: "em_2" }));
    const h = harness({ fetch: m.fn, env });
    writeFileSync(join(h.dir, "receipt.pdf"), Buffer.from([1, 2, 3]));
    const code = await h.run([
      "send", "--from", "r@acme.xyz", "--to", "a@x.com", "--template", "receipt", "--template-version", "2",
      "--var", "name=Ada", "--vars", '{"total": 42}', "--attach", "receipt.pdf", "--json",
    ]);
    expect(code).toBe(0);
    expect(m.calls[0].body).toEqual({
      from: "r@acme.xyz", to: ["a@x.com"],
      template: { id: "receipt", version: 2, variables: { total: 42, name: "Ada" } },
      attachments: [{ filename: "receipt.pdf", content: "AQID", content_type: "application/pdf" }],
    });
    expect(JSON.parse(h.stdout[0])).toEqual({ id: "em_2" });
  });

  it("--dry-run sends nothing and needs no key", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn });
    expect(await h.run(["emails", "send", "--from", "a@acme.xyz", "--to", "b@x.com", "--subject", "s", "--html", "<p>x</p>", "--dry-run"])).toBe(0);
    expect(m.calls).toHaveLength(0);
    expect(h.stdout[0]).toContain("Dry run");
  });

  it("refuses a send with no body (exit 2) and a blocked attachment", async () => {
    const h = harness({ env });
    expect(await h.run(["emails", "send", "--from", "a@acme.xyz", "--to", "b@x.com", "--subject", "s"])).toBe(2);
    writeFileSync(join(h.dir, "x.exe"), "MZ");
    expect(await h.run(["emails", "send", "--from", "a@acme.xyz", "--to", "b@x.com", "--subject", "s", "--text", "t", "--attach", "x.exe"])).toBe(2);
    expect(h.stderr.join("\n")).toMatch(/cannot be attached/);
  });

  it("an API error exits 1, as JSON on stderr with --json", async () => {
    const h = harness({ fetch: mockFetch(apiError(403, "DOMAIN_NOT_VERIFIED", { domain: "acme.xyz" })).fn, env });
    expect(await h.run(["emails", "send", "--from", "a@acme.xyz", "--to", "b@x.com", "--subject", "s", "--text", "t", "--json"])).toBe(1);
    expect(JSON.parse(h.stderr[0])).toEqual({
      error: { code: "DOMAIN_NOT_VERIFIED", message: "DOMAIN_NOT_VERIFIED happened", status: 403, details: { domain: "acme.xyz" }, request_id: "req_1", retry_after: null },
    });
    expect(h.stdout).toHaveLength(0);
  });

  it("--file gives the whole body and flags override it", async () => {
    const m = mockFetch(ok({ id: "e" }));
    const h = harness({ fetch: m.fn, env });
    writeFileSync(join(h.dir, "body.json"), JSON.stringify({ from: "a@acme.xyz", to: "b@x.com", subject: "old", text: "t" }));
    expect(await h.run(["emails", "send", "--file", "body.json", "--subject", "new"])).toBe(0);
    expect(m.calls[0].body).toEqual({ from: "a@acme.xyz", to: "b@x.com", subject: "new", text: "t" });
  });
});

describe("emails list / get / cancel / reschedule", () => {
  it("list passes filters and prints a table with the next cursor", async () => {
    const m = mockFetch(ok({ data: [{ id: "em_1", status: "delivered", environment: "live", created_at: "2026-12-01T00:00:00Z", recipient_count: 2, subject: "Hi" }], has_more: true, next_cursor: "c2" }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["emails", "list", "--status", "delivered", "--tag", "kind:receipt", "--limit", "1"])).toBe(0);
    expect(m.calls[0].url).toBe(`${BASE}/emails?limit=1&status=delivered&tag=kind%3Areceipt`);
    expect(h.stdout[0]).toMatch(/em_1\s+delivered\s+live/);
    expect(h.stdout[0]).toContain("--cursor c2");
  });

  it("get prints recipients, events and template info", async () => {
    const m = mockFetch(ok({
      id: "em_1", environment: "live", from: "a@acme.xyz", subject: "Hi", created_at: "t", status: "partially_failed", scheduled_at: null,
      tags: [], template_id: "tpl_1", template_version: 3, attachments: [{ filename: "r.pdf", size: 3, content_type: "application/pdf" }, { filename: "logo.png", size: 9, content_type: "image/png", content_id: "logo" }],
      recipients: [{ id: "r1", kind: "to", address: "a@x.com", type: "email", status: "bounced", last_event_at: "t" }],
      events: [{ type: "bounced", recipient_id: "r1", created_at: "t", bounce: { type: "hard", subtype: "NoEmail" } }],
    }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["emails", "get", "em_1"])).toBe(0);
    const out = h.stdout[0];
    expect(out).toContain("Template:  tpl_1 v3");
    expect(out).toContain("r.pdf");
    expect(out).toContain("cid:logo");
    expect(out).toContain("bounced (hard/NoEmail)");
  });

  it("cancel and reschedule", async () => {
    const m = mockFetch(ok({ id: "em_1", status: "canceled" }), ok({ id: "em_2", status: "scheduled", scheduled_at: "2026-12-03T09:00:00.000Z" }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run(["emails", "cancel", "em_1"])).toBe(0);
    expect(await h.run(["emails", "reschedule", "em_2", "--at", "2026-12-03T09:00:00Z"])).toBe(0);
    expect(m.calls.map((c) => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual(["POST /emails/em_1/cancel", "PATCH /emails/em_2"]);
    expect(m.calls[1].body).toEqual({ scheduled_at: "2026-12-03T09:00:00Z" });
  });

  it("cancel of an email already sent is exit 1 with the code", async () => {
    const h = harness({ fetch: mockFetch(apiError(409, "EMAIL_NOT_SCHEDULED", { status: "sent" })).fn, env });
    expect(await h.run(["emails", "cancel", "em_1"])).toBe(1);
    expect(h.stderr[0]).toMatch(/^Error EMAIL_NOT_SCHEDULED/);
  });

  it("an unknown subcommand is exit 2", async () => {
    expect(await harness({ env }).run(["emails", "explode"])).toBe(2);
  });
});

describe("otp send", () => {
  const base = ["otp", "send", "--from", "Acme <security@acme.xyz>", "--to", "a@x.com", "--code", "794884", "--brand", "Acme", "--purpose", "sign_in"];

  it("POSTs to /emails/otp with defaults", async () => {
    const m = mockFetch(ok({ id: "em_otp" }, 202));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run([...base, "--idempotency-key", "login-1"])).toBe(0);
    expect(m.calls[0].url).toBe(`${BASE}/emails/otp`);
    expect(m.calls[0].headers["Idempotency-Key"]).toBe("login-1");
    expect(m.calls[0].body).toEqual({ from: "Acme <security@acme.xyz>", to: "a@x.com", code: "794884", brand: "Acme", expires_in_minutes: 10, purpose: "sign_in" });
  });

  it("checks code and purpose locally", async () => {
    const h = harness({ env });
    expect(await h.run([...base.slice(0, 7), "12", "--brand", "Acme", "--purpose", "sign_in"])).toBe(2);
    expect(await h.run([...base.slice(0, -1), "login"])).toBe(2);
  });

  it("applies the API's OTP rules before sending (exit 2, no request)", async () => {
    const m = mockFetch();
    const h = harness({ fetch: m.fn, env });
    const brandAt = base.indexOf("--brand") + 1;
    const withBrand = (b: string) => base.map((x, i) => (i === brandAt ? b : x));
    expect(await h.run(withBrand("Acme 2026"))).toBe(2);
    expect(h.stderr.at(-1)).toMatch(/4 or more digits/);
    expect(await h.run([...base, "--link", "https://acme.xyz/v?c=794884"])).toBe(2);
    expect(h.stderr.at(-1)).toMatch(/must not contain the code/);
    expect(await h.run([...base, "--locale", "de"])).toBe(2);
    expect(await h.run([...base, "--expires-in", "1441"])).toBe(2);
    expect(await h.run([...base, "--tag", "kind=x"])).toBe(2);
    expect(m.calls).toHaveLength(0);
  });

  it("passes reply-to, tags, locale and a pinned template version", async () => {
    const m = mockFetch(ok({ id: "e" }));
    const h = harness({ fetch: m.fn, env });
    expect(await h.run([...base, "--reply-to", "help@acme.xyz", "--tag", "app=web", "--locale", "en-GB", "--template", "otp-brand", "--template-version", "2", "--var", "color=red"])).toBe(0);
    expect(m.calls[0].body).toMatchObject({
      reply_to: "help@acme.xyz", tags: [{ name: "app", value: "web" }], locale: "en-GB",
      template: { id: "otp-brand", version: 2, variables: { color: "red" } },
    });
  });

  it("--dry-run masks the code", async () => {
    const h = harness({ env });
    expect(await h.run([...base, "--dry-run"])).toBe(0);
    expect(h.stdout[0]).not.toContain("794884");
  });
});
