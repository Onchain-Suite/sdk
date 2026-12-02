import { int, parse, required, str, noPositionals } from "../args.js";
import { makeClient } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit } from "../output.js";
import type { OtpPurpose, SendOtpParams } from "../sdk.js";
import { redactForDisplay, variables } from "./inputs.js";

const PURPOSES: OtpPurpose[] = ["sign_in", "sign_up", "verify_email", "reset_password", "confirm_action"];

export async function otp(ctx: Ctx, sub: string | undefined, argv: string[]): Promise<void> {
  if (sub !== "send") throw new UsageError(`unknown command: otp ${sub ?? ""}`.trim());
  const p = parse(argv, {
    from: { type: "string" },
    to: { type: "string" },
    code: { type: "string" },
    brand: { type: "string" },
    "expires-in": { type: "string" },
    purpose: { type: "string" },
    link: { type: "string" },
    locale: { type: "string" },
    template: { type: "string" },
    var: { type: "string", multiple: true },
    vars: { type: "string" },
    "vars-file": { type: "string" },
    "idempotency-key": { type: "string" },
    "dry-run": { type: "boolean" },
  });
  noPositionals(p);
  const v = p.values;
  const purpose = required(v, "purpose") as OtpPurpose;
  if (!PURPOSES.includes(purpose)) throw new UsageError(`--purpose must be one of ${PURPOSES.join(", ")}`);
  const code = required(v, "code");
  if (!/^[A-Za-z0-9]{4,10}$/.test(code)) throw new UsageError("--code must be 4-10 letters or digits");

  const body: SendOtpParams = {
    from: required(v, "from"),
    to: required(v, "to"),
    code,
    brand: required(v, "brand"),
    expires_in_minutes: int(v, "expires-in") ?? 10,
    purpose,
  };
  if (str(v, "link")) body.link = str(v, "link");
  if (str(v, "locale")) body.locale = str(v, "locale");
  const vars = await variables(ctx, v);
  const template = str(v, "template");
  if (template) body.template = { id: template, ...(vars ? { variables: vars } : {}) };
  else if (vars) throw new UsageError("--var/--vars need --template");

  const json = Boolean(v.json);
  if (v["dry-run"]) {
    // The code is the secret here; a dry run shows where it goes, not what it is.
    const shown = { ...body, code: "•".repeat(code.length) };
    emit(ctx, json, { dry_run: true, request: redactForDisplay(shown) }, () =>
      `Dry run, nothing sent. POST /emails/otp\n${JSON.stringify(shown, null, 2)}`,
    );
    return;
  }
  const client = await makeClient(ctx, v);
  const res = await client.emails.sendOtp(body, { idempotencyKey: str(v, "idempotency-key") });
  emit(ctx, json, res, () => `Accepted ${res.id}`);
}
