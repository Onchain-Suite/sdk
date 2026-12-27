import type { HttpClient, RequestOptions } from "../http.js";
import { pathSegment } from "../paging.js";
import { CATALOG } from "./catalog.js";
import type { AgentCatalog, AgentOperation } from "./types.js";

export type * from "./types.js";
export { CATALOG as AGENT_CATALOG };

export interface AgentCallArgs {
  /** Path parameters by name, e.g. `{ id: "cmp_1" }`. */
  params?: Record<string, string | number>;
  /** Query string values. */
  query?: Record<string, string | number | undefined>;
  /** JSON request body. */
  body?: unknown;
  /** Makes a POST safe to retry: a repeat with the same key does nothing new. */
  idempotencyKey?: string;
}

/**
 * The dashboard API, as an agent key sees it: every operation the backend
 * opens to agent keys (campaigns, automations, audience, forms, intelligence,
 * analytics, templates, settings), called by name.
 *
 * ```ts
 * const os = new OnchainSuiteServer(process.env.ONCHAINSUITE_API_KEY);
 * const list = await os.agent.call("campaigns.list-campaigns", { query: { limit: 20 } });
 * ```
 *
 * The key needs agent scopes (`campaigns:read`, `campaigns:write`, …) and the
 * workspace needs agent access on. A `send`-level operation (launching a
 * campaign, publishing an automation) needs the `send` scope for its area.
 */
export class AgentApi {
  private readonly byName: Map<string, AgentOperation>;

  constructor(
    private readonly http: HttpClient,
    private readonly client?: string,
    readonly catalog: AgentCatalog = CATALOG,
  ) {
    this.byName = new Map(catalog.operations.map((o) => [o.name, o]));
  }

  /** Every operation, optionally for one area. */
  operations(area?: string): AgentOperation[] {
    return area ? this.catalog.operations.filter((o) => o.area === area) : this.catalog.operations;
  }

  operation(name: string): AgentOperation | undefined {
    return this.byName.get(name);
  }

  async call<T = unknown>(name: string, args: AgentCallArgs = {}): Promise<T> {
    const op = this.byName.get(name);
    if (!op) throw new Error(`OnchainSuite: unknown agent operation "${name}"`);
    if (op.multipart) {
      throw new Error(`OnchainSuite: "${name}" takes a file upload and cannot be called through the JSON client`);
    }
    return this.http.request<T>(this.request(op, args));
  }

  /** The HTTP request `call` would make: useful for dry runs and confirmations. */
  request(op: AgentOperation, args: AgentCallArgs = {}): RequestOptions {
    const params = args.params ?? {};
    const path = op.path.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
      const v = params[k];
      if (v === undefined || v === "") throw new Error(`OnchainSuite: "${op.name}" needs path parameter "${k}"`);
      return pathSegment(String(v), `Path parameter "${k}"`);
    });
    for (const q of op.queryParams) {
      if (q.required && args.query?.[q.name] === undefined) {
        throw new Error(`OnchainSuite: "${op.name}" needs query parameter "${q.name}"`);
      }
    }
    if (op.bodyRequired && args.body === undefined) {
      throw new Error(`OnchainSuite: "${op.name}" needs a request body`);
    }
    const method = op.method.toUpperCase() as RequestOptions["method"];
    const hasBody = method !== "GET" && method !== "DELETE";
    return {
      method,
      path,
      query: args.query,
      body: hasBody ? (args.body ?? (method === "POST" ? {} : undefined)) : undefined,
      idempotencyKey: args.idempotencyKey,
      // Reads change nothing, so a POST that only reads is safe to repeat.
      safeToRepeat: agentCallLevel(op, args) === "read",
      headers: this.client ? { "X-Agent-Client": this.client } : undefined,
    };
  }
}

/**
 * The level this call needs, which its arguments can raise. `tools/run` is a read
 * until an action tool is confirmed; then it creates a draft campaign or
 * automation, so it is a write: not repeated after a failure, and asked about.
 */
export function agentCallLevel(op: AgentOperation, args: AgentCallArgs = {}): AgentOperation["level"] {
  if (op.name !== "intelligence.meta-run-tool") return op.level;
  const body = args.body as { args?: { confirm?: unknown } } | null | undefined;
  return body?.args?.confirm === true ? "write" : op.level;
}
