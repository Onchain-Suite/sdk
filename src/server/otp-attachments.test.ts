// @vitest-environment node
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AttachmentFetchFailedError,
  ERROR_CLASSES,
  OnchainSuiteError,
  OnchainSuiteServer,
  RateLimitedError,
  attachmentFromBytes,
  attachmentFromFile,
  attachmentFromUrl,
  createError,
  type FetchLike,
} from "./index";
import { apiError, mockFetch, ok } from "./mock-fetch.test-helper";

const client = (fn: FetchLike) => new OnchainSuiteServer("sk_test_abc", { fetch: fn, maxRetries: 0 });

const otp = {
  from: "Acme <security@acme.xyz>",
  to: "ada@example.com",
  code: "794884",
  brand: "Acme",
  expires_in_minutes: 10,
  purpose: "sign_in" as const,
};

describe("emails.sendOtp", () => {
  it("POSTs to /emails/otp with the idempotency key", async () => {
    const m = mockFetch(ok({ id: "em_otp" }, 202));
    await expect(client(m.fn).emails.sendOtp(otp, { idempotencyKey: "login-9" })).resolves.toEqual({ id: "em_otp" });
    expect(m.calls[0].url).toBe("https://api.onchainsuite.com/api/v1/emails/otp");
    expect(m.calls[0].body).toEqual(otp);
    expect(m.calls[0].headers["Idempotency-Key"]).toBe("login-9");
  });

  it("refuses a malformed code before calling the API", () => {
    const m = mockFetch();
    const c = client(m.fn);
    expect(() => c.emails.sendOtp({ ...otp, code: "12" })).toThrow(/4-10/);
    expect(() => c.emails.sendOtp({ ...otp, code: "12 34" })).toThrow(/4-10/);
    expect(() => c.emails.sendOtp({ ...otp, brand: "" })).toThrow(/brand/);
    expect(m.calls).toHaveLength(0);
  });

  it.each([
    [{ to: ["a@x.com", "b@x.com"] }, /exactly one recipient/],
    [{ to: "a@x.com, b@x.com" }, /exactly one recipient/],
    [{ locale: "fr" }, /en or en-XX/],
    [{ locale: "en-GB" }, null],
    [{ expires_in_minutes: 0 }, /1 to 1440/],
    [{ expires_in_minutes: 1441 }, /1 to 1440/],
    [{ expires_in_minutes: 2.5 }, /1 to 1440/],
    [{ brand: "Acme 2026" }, /4 or more digits/],
    [{ brand: "Acme 202" }, null],
    [{ brand: "<b>Acme</b>" }, /without < or >/],
    [{ link: "https://acme.xyz/verify?c=794884" }, /must not contain the code/],
    [{ link: "http://acme.xyz/verify" }, /https/],
    [{ purpose: "login" }, /purpose must be one of/],
    [{ tags: { kind: "x" } }, /set by the API/],
    [{ subject: "Your code" }, /subject is not accepted/],
    [{ html: "<p>x</p>" }, /html is not accepted/],
    [{ headers: { "X-A": "1" } }, /headers is not accepted/],
    [{ scheduled_at: "2026-12-03T00:00:00Z" }, /scheduled_at is not accepted/],
  ])("checks %j locally", async (over, error) => {
    const m = mockFetch(ok({ id: "e" }));
    const call = () => client(m.fn).emails.sendOtp({ ...otp, ...over } as never);
    if (error) {
      expect(call).toThrow(error);
      expect(m.calls).toHaveLength(0);
    } else {
      await expect(call()).resolves.toEqual({ id: "e" });
    }
  });

  it("passes a custom template through", async () => {
    const m = mockFetch(ok({ id: "e" }));
    await client(m.fn).emails.sendOtp({ ...otp, template: { id: "otp-branded", variables: { color: "red" } } });
    expect(m.calls[0].body).toMatchObject({ template: { id: "otp-branded", variables: { color: "red" } } });
  });
});

describe("emails.reschedule", () => {
  it("is update under the documented name", async () => {
    const m = mockFetch(ok({ id: "e", status: "scheduled", scheduled_at: "2026-12-03T00:00:00.000Z" }));
    await client(m.fn).emails.reschedule("e", { scheduled_at: new Date("2026-12-03T00:00:00Z") });
    expect(m.calls[0]).toMatchObject({ method: "PATCH", body: { scheduled_at: "2026-12-03T00:00:00.000Z" } });
  });
});

describe("attachments", () => {
  it("attachmentFromBytes base64-encodes and infers the type", () => {
    const a = attachmentFromBytes("hello.txt", new TextEncoder().encode("hello"));
    expect(a).toEqual({ filename: "hello.txt", content: "aGVsbG8=", content_type: "text/plain" });
  });

  it("attachmentFromFile reads from disk, keeps content_id for inline images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocs-att-"));
    const file = join(dir, "logo.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const a = await attachmentFromFile(file, { content_id: "logo" });
    expect(a).toEqual({ filename: "logo.png", content: "iVBORw==", content_type: "image/png", content_id: "logo" });
  });

  it("refuses blocked extensions, whatever the case", () => {
    expect(() => attachmentFromBytes("run.EXE", new Uint8Array(1))).toThrow(/cannot be attached/);
    expect(() => attachmentFromBytes("x.ps1", new Uint8Array(1))).toThrow(/cannot be attached/);
    expect(() => attachmentFromUrl("https://cdn.acme.xyz/a.js")).toThrow(/cannot be attached/);
  });

  it("refuses bad filenames and a blocked type hidden behind trailing dots", () => {
    expect(() => attachmentFromBytes("a/b.pdf", new Uint8Array(1))).toThrow(/may not contain/);
    expect(() => attachmentFromBytes('a"b.pdf', new Uint8Array(1))).toThrow(/may not contain/);
    expect(() => attachmentFromBytes("x".repeat(256) + ".pdf", new Uint8Array(1))).toThrow(/255/);
    expect(() => attachmentFromBytes("run.exe. ", new Uint8Array(1))).toThrow(/cannot be attached/);
  });

  it("checks the per-request caps across a batch before uploading", async () => {
    const m = mockFetch();
    const c = client(m.fn);
    const big = { filename: "big.bin", content: "A".repeat(Math.ceil((7 * 1024 * 1024 * 4) / 3)) }; // ~7 MB
    const mk = (attachments: unknown[]) => ({ from: "a@acme.xyz", to: "b@x.com", subject: "s", text: "t", attachments }) as never;
    expect(() => c.emails.batch([mk([big]), mk([big]), mk([big])])).toThrow(/20 MB per request/);
    const url = (i: number) => ({ filename: `f${i}.pdf`, path: `https://cdn.acme.xyz/${i}.pdf` });
    expect(() => c.emails.batch([mk([1, 2, 3, 4, 5, 6].map(url)), mk([7, 8, 9, 10, 11].map(url))])).toThrow(/at most 10 per request/);
    expect(() => c.emails.send(mk([big, big]))).toThrow(/10 MB per email/);
    expect(() => c.emails.send(mk(Array.from({ length: 11 }, (_, i) => url(i))))).toThrow(/at most 10 files/);
    expect(m.calls).toHaveLength(0);
  });

  it("refuses a file over 10 MB", () => {
    expect(() => attachmentFromBytes("big.pdf", new Uint8Array(10 * 1024 * 1024 + 1))).toThrow(/10 MB/);
  });

  it("attachmentFromUrl takes https only and names the file from the path", () => {
    expect(attachmentFromUrl("https://cdn.acme.xyz/invoices/INV%2042.pdf")).toEqual({
      filename: "INV 42.pdf",
      path: "https://cdn.acme.xyz/invoices/INV%2042.pdf",
    });
    expect(() => attachmentFromUrl("http://cdn.acme.xyz/a.pdf")).toThrow(/https/);
  });

  it("are sent as given on emails.send", async () => {
    const m = mockFetch(ok({ id: "e" }));
    const att = attachmentFromBytes("r.pdf", new Uint8Array([1, 2, 3]));
    await client(m.fn).emails.send({ from: "a@acme.xyz", to: "b@x.com", subject: "s", text: "t", attachments: [att] });
    expect(m.calls[0].body).toMatchObject({ attachments: [{ filename: "r.pdf", content: "AQID", content_type: "application/pdf" }] });
  });
});

describe("typed errors", () => {
  it("there is one class per known code, each named after it", () => {
    for (const [code, Cls] of Object.entries(ERROR_CLASSES)) {
      const e = new Cls({ code, message: "m", status: 400 });
      expect(e).toBeInstanceOf(OnchainSuiteError);
      expect(e.name).toMatch(/Error$/);
      expect(e.name).not.toBe("OnchainSuiteError");
      expect(createError({ code, message: "m", status: 400 })).toBeInstanceOf(Cls);
    }
  });

  it("an unknown code is a plain OnchainSuiteError that keeps its code", async () => {
    const m = mockFetch(apiError(422, "SOMETHING_NEW"));
    const err = await client(m.fn).emails.get("x").catch((e) => e);
    expect(err.constructor).toBe(OnchainSuiteError);
    expect(err.code).toBe("SOMETHING_NEW");
  });

  it("a 429 is a RateLimitedError with retryAfter", async () => {
    const m = mockFetch(apiError(429, "RATE_LIMITED", {}, { "Retry-After": "120" }));
    const err = await client(m.fn).emails.get("x").catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfter).toBe(120);
  });

  it("attachment fetch failures carry details.reason on a typed error", async () => {
    const m = mockFetch(apiError(422, "ATTACHMENT_FETCH_FAILED", { reason: "redirect" }));
    const err = await client(m.fn)
      .emails.send({ from: "a@acme.xyz", to: "b@x.com", subject: "s", text: "t", attachments: [attachmentFromUrl("https://cdn.acme.xyz/a.pdf")] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(AttachmentFetchFailedError);
    expect(err.details).toEqual({ reason: "redirect" });
  });

  it("the retired *_NOT_SUPPORTED_YET codes are gone, the new ones are present", () => {
    expect(ERROR_CLASSES).not.toHaveProperty("ATTACHMENTS_NOT_SUPPORTED_YET");
    expect(ERROR_CLASSES).not.toHaveProperty("TEMPLATES_NOT_SUPPORTED_YET");
    for (const code of [
      "TEMPLATE_ALIAS_TAKEN", "TEMPLATE_PUBLISH_CONFLICT", "TEMPLATE_NOT_PUBLISHED", "TEMPLATE_VARIABLE_MISSING",
      "TEST_RECIPIENT_NOT_MEMBER", "ATTACHMENT_TYPE_BLOCKED", "ATTACHMENTS_TOO_LARGE", "ATTACHMENT_FETCH_FAILED",
    ]) {
      expect(ERROR_CLASSES, code).toHaveProperty(code);
    }
  });

  it("a code-less 404 still maps to NotFoundError via the status fallback", async () => {
    const m = mockFetch({ status: 404, body: { message: "Cannot GET" } });
    const err = await client(m.fn).emails.get("x").catch((e) => e);
    expect(err.name).toBe("NotFoundError");
  });
});
