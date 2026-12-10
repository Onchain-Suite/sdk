import { startHttpServer } from "./http.js";

/**
 * Hosted MCP server entry (mcp.onchainsuite.com). Configuration:
 *   PORT                      default 8080
 *   MCP_RESOURCE_URL          default https://mcp.onchainsuite.com/mcp (must equal the backend's)
 *   MCP_AUTH_ISSUER           default https://api.onchainsuite.com/api/v1/auth
 *   ONCHAINSUITE_BASE_URL     default https://api.onchainsuite.com/api/v1
 *   MCP_JWKS_URL              default ${MCP_AUTH_ISSUER}/jwks
 */
const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;

const config = {
  resource: env("MCP_RESOURCE_URL", "https://mcp.onchainsuite.com/mcp"),
  issuer: env("MCP_AUTH_ISSUER", "https://api.onchainsuite.com/api/v1/auth"),
  apiBaseUrl: env("ONCHAINSUITE_BASE_URL", "https://api.onchainsuite.com/api/v1"),
  jwksUrl: process.env.MCP_JWKS_URL?.trim() || undefined,
};
const port = Number(env("PORT", "8080"));

startHttpServer(config, port);
process.stderr.write(`onchainsuite-mcp-http: ${config.resource} on :${port} (issuer ${config.issuer})\n`);
