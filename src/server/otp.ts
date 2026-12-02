import type { SendOtpParams } from "./types.js";

const PURPOSES = new Set(["sign_in", "sign_up", "verify_email", "reset_password", "confirm_action"]);
const FORBIDDEN = ["subject", "html", "text", "headers", "scheduled_at", "attachments", "cc", "bcc"] as const;
const RESERVED_TAGS = new Set(["kind", "purpose"]);

/**
 * The rules `POST /emails/otp` enforces, checked before the request so a
 * mistake names its field without a round trip. The API stays the authority:
 * it returns `422 VALIDATION_FAILED` with `details.field` for the same cases.
 */
export function checkOtp(p: SendOtpParams): void {
  const fail = (msg: string): never => {
    throw new TypeError(`emails.sendOtp(): ${msg}`);
  };
  if (!p || typeof p !== "object") fail("takes an object");
  for (const k of ["from", "code", "brand", "purpose"] as const) {
    if (typeof p[k] !== "string" || !p[k].trim()) fail(`${k} is required`);
  }
  const to = p.to as unknown;
  if (Array.isArray(to)) {
    if (to.length !== 1) fail("to must be exactly one recipient");
  } else if (typeof to !== "string" || !to.trim()) {
    fail("to is required");
  } else if (to.includes(",")) {
    fail("to must be exactly one recipient");
  }
  if (!/^[A-Za-z0-9]{4,10}$/.test(p.code)) fail("code must be 4-10 letters or digits");
  if (p.brand.length > 60) fail("brand must be at most 60 characters");
  if (/[\r\n<>]/.test(p.brand)) fail("brand must be one line, without < or >");
  if (/\d{4,}/.test(p.brand)) {
    fail("brand may not contain 4 or more digits in a row (it would read as a second code)");
  }
  const mins = p.expires_in_minutes;
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
    fail("expires_in_minutes must be a whole number from 1 to 1440");
  }
  if (!PURPOSES.has(p.purpose)) fail(`purpose must be one of ${[...PURPOSES].join(", ")}`);
  if (p.link !== undefined) {
    if (typeof p.link !== "string" || !/^https:\/\//i.test(p.link)) fail("link must be an https:// URL");
    if (p.link.includes(p.code)) fail("link must not contain the code (the code appears once)");
  }
  if (p.locale !== undefined && !/^en(-[A-Za-z]{2})?$/.test(p.locale)) {
    fail("locale must be en or en-XX; other locales are not supported yet");
  }
  if (p.tags !== undefined) {
    const names = Array.isArray(p.tags) ? p.tags.map((t) => t.name) : Object.keys(p.tags);
    if (names.length > 8) fail("at most 8 tags");
    const reserved = names.find((n) => RESERVED_TAGS.has(n));
    if (reserved) fail(`the tag "${reserved}" is set by the API`);
  }
  for (const k of FORBIDDEN) {
    if ((p as unknown as Record<string, unknown>)[k] !== undefined) {
      fail(`${k} is not accepted: a code is sent now, in the built-in layout or your template`);
    }
  }
}
