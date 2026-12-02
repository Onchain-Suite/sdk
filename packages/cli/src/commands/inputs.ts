import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { int, list, pairs, parseJson, str, type Values } from "../args.js";
import { UsageError, type Ctx } from "../context.js";
import { attachmentFromFile, attachmentFromUrl, type Attachment, type TemplateRef } from "../sdk.js";

export const abs = (ctx: Ctx, p: string) => (isAbsolute(p) ? p : resolve(ctx.cwd, p));

export async function readText(ctx: Ctx, p: string): Promise<string> {
  if (p === "-") return ctx.readStdin();
  try {
    return await readFile(abs(ctx, p), "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${p}: ${(e as Error).message}`);
  }
}

/** `--html "<p>…"` or `--html-file body.html`, not both. */
export async function inlineOrFile(ctx: Ctx, v: Values, name: string): Promise<string | undefined> {
  const inline = str(v, name);
  const file = str(v, `${name}-file`);
  if (inline !== undefined && file !== undefined) {
    throw new UsageError(`use --${name} or --${name}-file, not both`);
  }
  return file !== undefined ? readText(ctx, file) : inline;
}

/** Merges `--vars '{"a":1}'`, `--vars-file v.json` and `--var a=1` (later wins). */
export async function variables(ctx: Ctx, v: Values): Promise<Record<string, unknown> | undefined> {
  let out: Record<string, unknown> | undefined;
  const file = str(v, "vars-file");
  if (file) out = { ...asObject(parseJson(await readText(ctx, file), file), file) };
  const inline = str(v, "vars");
  if (inline) out = { ...out, ...asObject(parseJson(inline, "--vars"), "--vars") };
  const kv = list(v, "var");
  if (kv.length) out = { ...out, ...pairs(kv, "var") };
  return out;
}

export function templateRef(
  id: string | undefined,
  v: Values,
  vars: Record<string, unknown> | undefined,
): TemplateRef | undefined {
  if (!id) {
    if (vars || str(v, "template-version")) {
      throw new UsageError("--var/--vars/--template-version need --template");
    }
    return undefined;
  }
  const ref: TemplateRef = { id };
  const version = int(v, "template-version");
  if (version !== undefined) ref.version = version;
  if (vars) ref.variables = vars;
  return ref;
}

/** `--attach invoice.pdf --attach https://cdn.acme.xyz/terms.pdf`. */
export async function attachments(ctx: Ctx, v: Values): Promise<Attachment[] | undefined> {
  const items = list(v, "attach");
  if (!items.length) return undefined;
  const out: Attachment[] = [];
  for (const item of items) {
    try {
      out.push(/^https?:\/\//i.test(item) ? attachmentFromUrl(item) : await attachmentFromFile(abs(ctx, item)));
    } catch (e) {
      throw new UsageError(`--attach ${item}: ${(e as Error).message}`);
    }
  }
  return out;
}

/** For `--dry-run`: the request as it would be sent, minus megabytes of base64. */
export function redactForDisplay(body: unknown): unknown {
  return JSON.parse(
    JSON.stringify(body, (k, val) =>
      k === "content" && typeof val === "string" && val.length > 64
        ? `<base64, ${Math.floor((val.length * 3) / 4)} bytes>`
        : val,
    ),
  );
}

export function asObject(x: unknown, where: string): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) {
    throw new UsageError(`${where} must be a JSON object`);
  }
  return x as Record<string, unknown>;
}
