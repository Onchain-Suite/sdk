import { list, pairs, parse, parseJson, str, type Values } from "../args.js";
import { makeClient } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit, table } from "../output.js";
import { AGENT_CATALOG, type AgentCallArgs, type AgentOperation } from "../sdk.js";
import { readText } from "./inputs.js";

/**
 * The dashboard API from the terminal, generated from the same catalog as the
 * SDK's `agent` client and the MCP server:
 *
 *   onchainsuite ops [--area a] [--level l] [--search words]
 *   onchainsuite ops describe <name>
 *   onchainsuite run <area.operation> [flags]
 *   onchainsuite <area> <operation> [flags]       (campaigns, automations, audience,
 *                                                  forms, intelligence, analytics)
 *
 * `templates` and `settings` are already the transactional-email commands, so
 * their dashboard operations are reached with `run`.
 */
export const OP_AREAS = ["campaigns", "automations", "audience", "forms", "intelligence", "analytics"] as const;

const CALL_OPTIONS = {
  param: { type: "string", multiple: true },
  query: { type: "string", multiple: true },
  body: { type: "string" },
  "body-file": { type: "string" },
  "idempotency-key": { type: "string" },
  yes: { type: "boolean" },
  "dry-run": { type: "boolean" },
} as const;

const operations = (): AgentOperation[] => AGENT_CATALOG.operations;
const find = (name: string) => operations().find((o) => o.name === name);

export async function ops(ctx: Ctx, argv: string[]): Promise<void> {
  if (argv[0] === "describe") {
    const p = parse(argv.slice(1), {});
    if (p.positionals.length !== 1) throw new UsageError("usage: onchainsuite ops describe <area.operation>");
    const op = mustFind(p.positionals[0]);
    emit(ctx, Boolean(p.values.json), op, () => describeOp(op));
    return;
  }
  const p = parse(argv, { area: { type: "string" }, level: { type: "string" }, search: { type: "string" } });
  const area = str(p.values, "area");
  const level = str(p.values, "level");
  const words = [...(str(p.values, "search") ?? "").toLowerCase().split(/\s+/), ...p.positionals.map((w) => w.toLowerCase())].filter(Boolean);
  const hits = operations()
    .filter((o) => !area || o.area === area)
    .filter((o) => !level || o.level === level)
    .filter((o) => words.every((w) => `${o.name} ${o.path} ${o.summary ?? ""}`.toLowerCase().includes(w)));
  emit(ctx, Boolean(p.values.json), hits.map(({ name, level, method, path, summary }) => ({ name, level, method, path, summary })), () =>
    hits.length
      ? table([["NAME", "LEVEL", "METHOD", "PATH", "SUMMARY"], ...hits.map((o) => [o.name, o.level, o.method, o.path, o.summary ?? ""])])
      : "No operations match.",
  );
}

/** `onchainsuite run campaigns.get-campaign c1`. */
export async function runOp(ctx: Ctx, argv: string[]): Promise<void> {
  const [name, ...rest] = argv;
  if (!name || name.startsWith("-")) throw new UsageError("usage: onchainsuite run <area.operation> [flags]");
  await callOp(ctx, mustFind(name), rest);
}

/** `onchainsuite campaigns get-campaign c1`. */
export async function areaOp(ctx: Ctx, area: string, sub: string | undefined, argv: string[]): Promise<void> {
  if (!sub || sub === "list-operations") {
    await ops(ctx, ["--area", area, ...argv]);
    return;
  }
  await callOp(ctx, mustFind(`${area}.${sub}`), argv);
}

async function callOp(ctx: Ctx, op: AgentOperation, argv: string[]): Promise<void> {
  const p = parse(argv, CALL_OPTIONS);
  const json = Boolean(p.values.json);
  if (op.multipart) throw new UsageError(`${op.name} takes a file upload; use the dashboard for it`);
  const args = await callArgs(ctx, op, p.values, p.positionals);
  const client = await makeClient(ctx, p.values);
  const request = client.agent.request(op, args);
  const preview = { operation: op.name, level: op.level, method: request.method, path: request.path, query: request.query ?? null, body: request.body ?? null };

  if (p.values["dry-run"]) {
    emit(ctx, json, { dry_run: true, ...preview }, () => `Dry run, nothing sent:\n${JSON.stringify(preview, null, 2)}`);
    return;
  }
  // Sends reach real people: never without an explicit --yes.
  if (op.level === "send" && !p.values.yes) {
    throw new UsageError(
      `${op.name} sends to real recipients. Check the request with --dry-run, then run again with --yes.\n${JSON.stringify(preview, null, 2)}`,
    );
  }
  if (op.method === "DELETE" && !p.values.yes) {
    throw new UsageError(`${op.name} deletes and cannot be undone. Run again with --yes.`);
  }
  const data = await client.agent.call(op.name, args);
  emit(ctx, json, data ?? null, () => JSON.stringify(data ?? null, null, 2));
}

async function callArgs(ctx: Ctx, op: AgentOperation, v: Values, positionals: string[]): Promise<AgentCallArgs> {
  const params: Record<string, string> = pairs(list(v, "param"), "param");
  // Positionals fill the path parameters not given with --param, in order.
  const open = op.pathParams.map((x) => x.name).filter((n) => params[n] === undefined);
  if (positionals.length > open.length) {
    throw new UsageError(`${op.name} takes ${op.pathParams.length} path parameter(s): ${op.pathParams.map((x) => x.name).join(", ") || "none"}`);
  }
  positionals.forEach((value, i) => (params[open[i]] = value));
  const missing = op.pathParams.map((x) => x.name).filter((n) => params[n] === undefined);
  if (missing.length) throw new UsageError(`${op.name} needs ${missing.map((n) => `--param ${n}=…`).join(" ")}`);

  const query = pairs(list(v, "query"), "query");
  const inline = str(v, "body");
  const file = str(v, "body-file");
  if (inline !== undefined && file !== undefined) throw new UsageError("use --body or --body-file, not both");
  const body =
    file !== undefined ? parseJson(await readText(ctx, file), file) : inline !== undefined ? parseJson(inline, "--body") : undefined;
  return {
    params,
    query: Object.keys(query).length ? query : undefined,
    body,
    idempotencyKey: str(v, "idempotency-key"),
  };
}

function mustFind(name: string): AgentOperation {
  const op = find(name);
  if (op) return op;
  const [area, sub] = name.split(".");
  const near = operations()
    .filter((o) => o.area === area && sub && o.name.includes(sub.split("-")[0]))
    .slice(0, 5)
    .map((o) => o.name);
  throw new UsageError(
    `unknown operation: ${name}${near.length ? `\nDid you mean: ${near.join(", ")}` : ""}\nList them with: onchainsuite ops${area ? ` --area ${area}` : ""}`,
  );
}

function describeOp(op: AgentOperation): string {
  const lines = [
    `${op.name}  (${op.level})`,
    `${op.method} ${op.path}`,
    op.summary ? `\n${op.summary}` : "",
    op.description && op.description !== op.summary ? op.description : "",
    op.pathParams.length ? `\nPath:  ${op.pathParams.map((x) => x.name).join(", ")}` : "",
    op.queryParams.length
      ? `Query: ${op.queryParams.map((q) => `${q.name}${q.required ? "!" : ""}`).join(", ")}`
      : "",
    op.body ? `Body:  ${JSON.stringify(op.body)}${op.bodyRequired ? " (required)" : ""}` : "",
    op.level === "send" ? "\nSends to real recipients: needs --yes and the key's send scope." : "",
  ];
  return lines.filter(Boolean).join("\n");
}
