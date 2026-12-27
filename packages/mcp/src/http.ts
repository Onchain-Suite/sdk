import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { registerAgentTools, type PendingSends } from "./agent-tools.js";
import { OnchainSuiteServer } from "./sdk.js";
import { registerTaskTools } from "./task-tools.js";
import { VERSION } from "./server.js";

/**
 * The hosted MCP server (mcp.onchainsuite.com): MCP over streamable HTTP,
 * authorized with OAuth 2.1.
 *
 * The OnchainSuite backend is the authorization server. A member connects an
 * app (Claude, ChatGPT, Cursor…), signs in, picks one workspace and approves
 * scopes; the app then sends a short-lived JWT access token on every request.
 * This server:
 *  - serves RFC 9728 protected-resource metadata, which tells the app where
 *    to sign in;
 *  - answers 401 with a `WWW-Authenticate` pointing at that metadata when a
 *    token is missing or bad, which is what starts the app's sign-in;
 *  - verifies the token (issuer, audience, `typ: at+jwt`, expiry, signature)
 *    and forwards it unchanged to the dashboard API, which applies the
 *    member's scopes, workspace and role on every call.
 *
 * It holds no data and no secrets. Stateless: each POST builds a fresh MCP
 * server; only send confirmations are kept, per connection, in memory, so run
 * one instance (or pin connections) until that store moves to Redis.
 */

export interface HttpServerConfig {
  /** Canonical resource id, the token audience: https://mcp.onchainsuite.com/mcp. */
  resource: string;
  /** Authorization server issuer: https://api.onchainsuite.com/api/v1/auth. */
  issuer: string;
  /** OnchainSuite API base the tools call, e.g. https://api.onchainsuite.com/api/v1. */
  apiBaseUrl: string;
  /** Defaults to `${issuer}/jwks`. */
  jwksUrl?: string;
  /** Scopes listed in the metadata. */
  scopesSupported?: string[];
  /** Replaces signature verification (tests). */
  verifyToken?: (token: string) => Promise<JWTPayload>;
}

/** Agent scopes, mirrored from the backend's agent-scopes.ts (send only where a send route exists). */
const AREAS = ["campaigns", "automations", "audience", "forms", "intelligence", "analytics", "templates", "settings"];
const SEND_AREAS = new Set(["campaigns", "automations", "audience"]);
export const DEFAULT_SCOPES = AREAS.flatMap((area) =>
  ["read", "write", "send"].filter((l) => l !== "send" || SEND_AREAS.has(area)).map((l) => `${area}:${l}`),
);

const MAX_CONNECTIONS = 5_000;
const MAX_BODY_BYTES = 1_000_000;
/** Messages in one JSON-RPC batch, and per member per minute. */
const MAX_BATCH = 20;
const MAX_MESSAGES_PER_MINUTE = 300;

export function createHttpHandler(config: HttpServerConfig) {
  const resource = config.resource.replace(/\/+$/, "");
  const resourceUrl = new URL(resource);
  const metadataPath = `/.well-known/oauth-protected-resource${resourceUrl.pathname === "/" ? "" : resourceUrl.pathname}`;
  const metadataUrl = `${resourceUrl.origin}${metadataPath}`;
  const metadata = {
    resource,
    authorization_servers: [config.issuer],
    scopes_supported: config.scopesSupported ?? DEFAULT_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "OnchainSuite",
    resource_documentation: "https://docs.onchainsuite.com",
  };

  const verify =
    config.verifyToken ??
    (() => {
      const jwks = createRemoteJWKSet(new URL(config.jwksUrl ?? `${config.issuer.replace(/\/+$/, "")}/jwks`));
      return async (token: string) =>
        (
          await jwtVerify(token, jwks, {
            issuer: config.issuer,
            audience: resource,
            typ: "at+jwt",
            requiredClaims: ["sub", "azp", "exp"],
          })
        ).payload;
    })();

  // Send confirmations per connection (member + app + workspace), oldest evicted.
  const pendingByConnection = new Map<string, PendingSends>();
  const pendingFor = (claims: JWTPayload): PendingSends => {
    const key = `${claims.sub}|${String(claims.azp)}|${String(claims.org_id ?? "")}`;
    let store = pendingByConnection.get(key);
    if (!store) {
      store = new Map();
      pendingByConnection.set(key, store);
      if (pendingByConnection.size > MAX_CONNECTIONS) {
        const oldest = pendingByConnection.keys().next().value;
        if (oldest !== undefined) pendingByConnection.delete(oldest);
      }
    }
    return store;
  };

  // The dashboard API has its own limits; this covers the tools that never call it.
  // One count per member for the current minute, so it cannot grow past a minute's members.
  let minute = 0;
  const used = new Map<string, number>();
  const overBudget = (member: string, messages: number): number => {
    const now = Date.now();
    if (Math.floor(now / 60_000) !== minute) {
      minute = Math.floor(now / 60_000);
      used.clear();
    }
    const total = (used.get(member) ?? 0) + messages;
    if (total > MAX_MESSAGES_PER_MINUTE) return Math.ceil(((minute + 1) * 60_000 - now) / 1000);
    used.set(member, total);
    return 0;
  };

  const challenge = (res: ServerResponse, error?: "invalid_token", description?: string) => {
    const parts = [`resource_metadata="${metadataUrl}"`];
    if (error) parts.push(`error="${error}"`);
    if (description) parts.push(`error_description="${description.replace(/"/g, "'")}"`);
    res.setHeader("WWW-Authenticate", `Bearer ${parts.join(", ")}`);
    json(res, 401, { error: error ?? "unauthorized", error_description: description ?? "Sign in to OnchainSuite to use this server." });
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    cors(res);
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === metadataPath)) {
      res.setHeader("Cache-Control", "public, max-age=3600");
      json(res, 200, metadata);
      return;
    }
    if (req.method === "GET" && path === "/healthz") {
      json(res, 200, { ok: true, version: VERSION });
      return;
    }
    if (path !== resourceUrl.pathname.replace(/\/+$/, "")) {
      json(res, 404, { error: "not_found" });
      return;
    }

    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return challenge(res);
    let claims: JWTPayload;
    try {
      claims = await verify(token);
    } catch {
      return challenge(res, "invalid_token", "The access token is invalid or expired");
    }

    if (req.method !== "POST") {
      // Stateless: no server-initiated stream to resume and no session to end.
      res.setHeader("Allow", "POST, OPTIONS");
      json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
      return;
    }

    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      return;
    }

    const messages = Array.isArray(body) ? body.length : 1;
    if (messages > MAX_BATCH) {
      json(res, 400, { jsonrpc: "2.0", error: { code: -32600, message: `A batch can hold at most ${MAX_BATCH} messages` }, id: null });
      return;
    }
    const wait = overBudget(String(claims.sub), messages);
    if (wait > 0) {
      res.setHeader("Retry-After", String(wait));
      json(res, 429, { jsonrpc: "2.0", error: { code: -32000, message: `Too many requests; retry in ${wait}s` }, id: null });
      return;
    }

    const client = new OnchainSuiteServer(token, { baseUrl: config.apiBaseUrl, agentClient: "onchainsuite-mcp-hosted" });
    const server = createHostedServer(client, pendingFor(claims));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) json(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  };
}

/** The dashboard API tools only: OAuth tokens never reach the transactional email API. */
export function createHostedServer(client: OnchainSuiteServer, pending: PendingSends): McpServer {
  const server = new McpServer(
    { name: "onchainsuite", version: VERSION },
    {
      instructions:
        "OnchainSuite dashboard: campaigns, automations, audience, forms, intelligence, analytics, templates. " +
        "You act as the member who connected you, in the one workspace they chose, with the scopes they approved. " +
        "For common jobs use the task tools: find_audience, draft_campaign, explain_performance, recommend_next, " +
        "launch_campaign. For anything else, find_operations, then describe_operation, then the run_* tool for the " +
        "operation's level. " +
        "Reads are safe. Writes change workspace data: say what you will change first. " +
        "Sends reach real people: run_send_operation returns a preview and a confirm_token; show the preview to the user " +
        "and only call again with the token after they agree. A 403 AGENT_SCOPE_REQUIRED means the member did not " +
        "grant that scope: tell them which one, do not retry.",
    },
  );
  registerAgentTools(server, client, { pending });
  registerTaskTools(server, client, { pending });
  return server;
}

/** Starts the hosted server on `port`. */
export function startHttpServer(config: HttpServerConfig, port: number): Server {
  const handler = createHttpHandler(config);
  const server = createHttpServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal_error" });
    });
  });
  server.listen(port);
  return server;
}

function cors(res: ServerResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version");
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}
