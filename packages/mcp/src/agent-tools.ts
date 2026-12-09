import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AgentCallArgs, AgentOperation, OnchainSuiteServer } from "./sdk.js";
import { call } from "./tools.js";

/**
 * The dashboard API (campaigns, automations, audience, forms, intelligence,
 * analytics, templates, settings) as five tools instead of ~300.
 *
 * Hundreds of tools would swamp a model's context and blow past client tool
 * limits, so the catalog is browsed (`find_operations`, `describe_operation`)
 * and run through one tool per level. Splitting by level lets a client's
 * permission prompt mean something: reads can be auto-approved, writes asked
 * about, and sends (launching a campaign, publishing an automation) need a
 * second, confirmed call carrying the token the first one returned.
 */

const CONFIRM_TTL_MS = 10 * 60_000;

const callArgs = {
  name: z.string().describe("Operation name from find_operations, e.g. campaigns.list-campaigns"),
  params: z.record(z.union([z.string(), z.number()])).optional().describe("Path parameters, e.g. { id: \"cmp_1\" }"),
  query: z.record(z.union([z.string(), z.number()])).optional().describe("Query string values"),
  body: z.unknown().optional().describe("JSON request body; describe_operation shows its schema"),
};

/** Send previews awaiting their confirmed second call, by confirm token. */
export type PendingSends = Map<string, { name: string; args: string; expires: number }>;

export interface AgentToolOptions {
  /**
   * Where send previews wait for confirmation. The stdio server keeps one per
   * process; the hosted server builds a server per HTTP request, so it passes
   * the same map for every request of one connection.
   */
  pending?: PendingSends;
}

export function registerAgentTools(
  server: McpServer,
  client: OnchainSuiteServer,
  options: AgentToolOptions = {},
): void {
  const api = client.agent;
  const pending: PendingSends = options.pending ?? new Map();

  const brief = (o: AgentOperation) => ({
    name: o.name,
    level: o.level,
    method: o.method,
    path: o.path,
    summary: o.summary ?? null,
  });

  server.registerTool(
    "find_operations",
    {
      title: "Find dashboard operations",
      description:
        "READ-ONLY. Searches the dashboard API this key can be scoped for: campaigns, automations, audience, forms, " +
        "intelligence, analytics, templates, settings. Returns operation names to pass to describe_operation and the run_* tools. " +
        "Level says which run tool to use: read → run_read_operation, write → run_write_operation, send → run_send_operation.",
      inputSchema: {
        search: z.string().optional().describe("Words to match against name, path and summary"),
        area: z.enum(["campaigns", "automations", "audience", "forms", "intelligence", "analytics", "templates", "settings"]).optional(),
        level: z.enum(["read", "write", "send"]).optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Default 40"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ search, area, level, limit }) => {
      const words = (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = api
        .operations(area)
        .filter((o) => !level || o.level === level)
        .filter((o) => !o.multipart)
        .filter((o) => {
          const hay = `${o.name} ${o.path} ${o.summary ?? ""}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
      return json({ total: hits.length, operations: hits.slice(0, limit ?? 40).map(brief) });
    },
  );

  server.registerTool(
    "describe_operation",
    {
      title: "Describe a dashboard operation",
      description: "READ-ONLY. One operation in full: parameters, query, request body schema (with the schemas it references), and level.",
      inputSchema: { name: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const op = api.operation(name);
      if (!op) return notFound(name);
      const refs = new Set<string>();
      collectRefs({ b: op.body, q: op.queryParams }, api.catalog.schemas, refs);
      const schemas = Object.fromEntries([...refs].map((r) => [r, api.catalog.schemas[r]]));
      const { controller: _c, handler: _h, ...rest } = op;
      return json({ ...rest, schemas });
    },
  );

  server.registerTool(
    "run_read_operation",
    {
      title: "Run a read operation",
      description:
        "READ-ONLY. Runs a dashboard operation whose level is read (lists, reports, previews, intelligence queries). Changes nothing. " +
        "Needs the area's read (or write) scope on the key.",
      inputSchema: callArgs,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ name, ...args }) => runAt("read", name, args as AgentCallArgs),
  );

  server.registerTool(
    "run_write_operation",
    {
      title: "WRITE: run a write operation",
      description:
        "WRITE, changes workspace data. Runs a dashboard operation whose level is write: create, update, delete, duplicate, " +
        "import, tag. Sends nothing to anyone. DELETE operations cannot be undone; confirm those with the user first. " +
        "Needs the area's write scope on the key; test keys cannot write.",
      inputSchema: { ...callArgs, idempotency_key: z.string().max(256).optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ name, idempotency_key, ...args }) =>
      runAt("write", name, { ...(args as AgentCallArgs), idempotencyKey: idempotency_key }),
  );

  server.registerTool(
    "run_send_operation",
    {
      title: "WRITE: run a send operation (two steps)",
      description:
        "WRITE, reaches real people. Runs a dashboard operation whose level is send: launching, scheduling or resuming a campaign, " +
        "sending a test, publishing or activating an automation, un-suppressing a contact. Two steps: call WITHOUT confirm_token " +
        "to get a preview of the exact request and a confirm_token; show the user what will be sent and to whom; then call again " +
        "with the same arguments plus confirm_token. Needs the area's send scope on the key.",
      inputSchema: { ...callArgs, idempotency_key: z.string().max(256).optional(), confirm_token: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ name, idempotency_key, confirm_token, ...rest }) => {
      const args: AgentCallArgs = { ...(rest as AgentCallArgs), idempotencyKey: idempotency_key };
      const op = api.operation(name);
      if (!op) return notFound(name);
      if (op.level !== "send") return wrongLevel(op, "send");
      const fingerprint = JSON.stringify([name, rest.params ?? null, rest.query ?? null, rest.body ?? null]);
      const now = Date.now();
      for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
      if (!confirm_token) {
        let request;
        try {
          request = api.request(op, args);
        } catch (e) {
          return call(() => Promise.reject(e));
        }
        const token = randomUUID();
        pending.set(token, { name, args: fingerprint, expires: now + CONFIRM_TTL_MS });
        return json({
          confirmation_required: true,
          confirm_token: token,
          expires_in_seconds: CONFIRM_TTL_MS / 1000,
          operation: brief(op),
          request: { method: request.method, path: request.path, query: request.query ?? null, body: request.body ?? null },
          next: "Show the user this request. Only after they agree, call run_send_operation again with the same arguments and confirm_token.",
        });
      }
      const p = pending.get(confirm_token);
      if (!p || p.name !== name || p.args !== fingerprint) {
        return error(
          "CONFIRMATION_MISMATCH",
          "confirm_token is unknown, expired, or was issued for different arguments. Call again without confirm_token for a fresh preview.",
        );
      }
      pending.delete(confirm_token);
      return call(() => api.call(name, args));
    },
  );

  async function runAt(level: "read" | "write", name: string, args: AgentCallArgs): Promise<CallToolResult> {
    const op = api.operation(name);
    if (!op) return notFound(name);
    if (op.level !== level) return wrongLevel(op, level);
    return call(() => api.call(name, args));
  }
}

function collectRefs(node: unknown, schemas: Record<string, unknown>, into: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectRefs(n, schemas, into);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string") {
      const name = v.split("/").pop()!;
      if (!into.has(name) && schemas[name]) {
        into.add(name);
        collectRefs(schemas[name], schemas, into);
      }
    } else collectRefs(v, schemas, into);
  }
}

const json = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

const error = (code: string, message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
});

const notFound = (name: string) =>
  error("UNKNOWN_OPERATION", `No operation "${name}". Use find_operations to list them.`);

const wrongLevel = (op: AgentOperation, used: string) =>
  error("WRONG_RUN_TOOL", `"${op.name}" is a ${op.level} operation; use run_${op.level}_operation, not run_${used}_operation.`);
