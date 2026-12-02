import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { OnchainSuiteServer, type ServerClientOptions } from "./sdk.js";
import { registerTools } from "./tools.js";

export const VERSION = "0.1.0";

export interface CreateServerOptions {
  apiKey: string;
  client?: ServerClientOptions;
}

export function createServer({ apiKey, client: clientOptions }: CreateServerOptions): McpServer {
  const client = new OnchainSuiteServer(apiKey, clientOptions);
  const environment = apiKey.startsWith("sk_live_") ? "live" : "test";
  const server = new McpServer(
    { name: "onchainsuite", version: VERSION },
    {
      instructions:
        "OnchainSuite transactional email. Tools marked WRITE send mail or change what live mail renders; " +
        "confirm recipients and content with the user before calling them. " +
        "Pass idempotency_key on every send so a retried call cannot send twice. " +
        "Use validate_template before publish_template. " +
        (environment === "test"
          ? "The configured key is a TEST key: nothing is delivered."
          : "The configured key is LIVE: sends are delivered."),
    },
  );
  registerTools(server, { client, environment });
  return server;
}
