import { parseArgs, type ParseArgsConfig } from "node:util";
import { UsageError } from "./context.js";

type Options = NonNullable<ParseArgsConfig["options"]>;

/** Flags every command takes. */
export const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  "api-key": { type: "string" },
  "base-url": { type: "string" },
  profile: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const satisfies Options;

export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

export interface Parsed {
  values: Values;
  positionals: string[];
}

export function parse(argv: string[], options: Options): Parsed {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { ...GLOBAL_OPTIONS, ...options },
      allowPositionals: true,
      strict: true,
    });
    return { values: values as Values, positionals };
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

export function str(v: Values, name: string): string | undefined {
  const x = v[name];
  return typeof x === "string" ? x : undefined;
}

export function list(v: Values, name: string): string[] {
  const x = v[name];
  if (Array.isArray(x)) return x.filter((s): s is string => typeof s === "string");
  return typeof x === "string" ? [x] : [];
}

export function int(v: Values, name: string): number | undefined {
  const s = str(v, name);
  if (s === undefined) return undefined;
  if (!/^\d+$/.test(s)) throw new UsageError(`--${name} must be a whole number`);
  return Number(s);
}

export function required(v: Values, name: string): string {
  const s = str(v, name);
  if (!s) throw new UsageError(`--${name} is required`);
  return s;
}

export function onePositional(p: Parsed, what: string): string {
  if (p.positionals.length !== 1) throw new UsageError(`expected exactly one ${what}`);
  return p.positionals[0];
}

/** `--var name=Ada --var plan=pro` → `{ name: "Ada", plan: "pro" }`. */
export function pairs(items: string[], flag: string, sep = "="): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) {
    const i = item.indexOf(sep);
    if (i <= 0) throw new UsageError(`--${flag} expects name${sep}value, got "${item}"`);
    out[item.slice(0, i).trim()] = item.slice(i + 1).trim();
  }
  return out;
}

export function parseJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${where} is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
}

export function noPositionals(p: Parsed): void {
  if (p.positionals.length) throw new UsageError(`unexpected argument: ${p.positionals[0]}`);
}
