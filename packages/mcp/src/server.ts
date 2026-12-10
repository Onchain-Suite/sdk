import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { OnchainSuiteServer, type ServerClientOptions } from "./sdk.js";
import { registerAgentTools } from "./agent-tools.js";
import { registerInappTools } from "./inapp-tools.js";
import { registerTaskTools } from "./task-tools.js";
import { registerTools } from "./tools.js";

// Set from package.json at build (esbuild --define), so a release's --version
// and MCP server version always match what npm installed.
declare const __PKG_VERSION__: string | undefined;
export const VERSION = typeof __PKG_VERSION__ === "string" ? __PKG_VERSION__ : "0.0.0-dev";

export interface CreateServerOptions {
  apiKey: string;
  client?: ServerClientOptions;
}

export function createServer({ apiKey, client: clientOptions }: CreateServerOptions): McpServer {
  const client = new OnchainSuiteServer(apiKey, { agentClient: "onchainsuite-mcp", ...clientOptions });
  const environment = apiKey.startsWith("sk_live_") ? "live" : "test";
  const server = new McpServer(
    { name: "onchainsuite", version: VERSION },
    {
      instructions:
        "OnchainSuite: transactional email, plus the dashboard API (campaigns, automations, audience, forms, " +
        "intelligence, analytics). For common jobs use the task tools: find_audience, draft_campaign, " +
        "explain_performance, recommend_next, launch_campaign. In-app for users without wallets, by your own user ID: " +
        "track_event, set_user_traits, set_user_subscription, send_inapp, erase_user. For anything else: find_operations, describe_operation " +
        "and the run_* tools. " +
        "Tools marked WRITE send mail or change workspace data; " +
        "confirm recipients and content with the user before calling them. " +
        "Pass idempotency_key on every send so a retried call cannot send twice. " +
        "Use validate_template before publish_template. " +
        (environment === "test"
          ? "The configured key is a TEST key: nothing is delivered."
          : "The configured key is LIVE: sends are delivered."),
    },
  );
  registerTools(server, { client, environment });
  const pending = new Map();
  registerAgentTools(server, client, { pending });
  registerTaskTools(server, client, { pending });
  registerInappTools(server, client, { pending });
  return server;
}
