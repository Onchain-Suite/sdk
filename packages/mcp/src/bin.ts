import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

// stdout is the MCP channel: everything human goes to stderr.
const apiKey = process.env.ONCHAINSUITE_API_KEY?.trim();
if (!apiKey || !/^sk_(live|test)_/.test(apiKey)) {
  process.stderr.write(
    "onchainsuite-mcp: set ONCHAINSUITE_API_KEY to a secret key (sk_test_… to try it; a send_only key for real use).\n",
  );
  process.exit(1);
}
if (apiKey.startsWith("sk_live_")) {
  process.stderr.write("onchainsuite-mcp: LIVE key: sends are delivered. Prefer a send_only key for agents.\n");
}

const server = createServer({
  apiKey,
  client: { baseUrl: process.env.ONCHAINSUITE_BASE_URL || undefined },
});
await server.connect(new StdioServerTransport());
