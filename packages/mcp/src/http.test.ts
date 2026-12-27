import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpHandler } from "./http.js";

const ISSUER = "https://api.test/api/v1/auth";
let RESOURCE = "";

let jwksServer: Server;
let apiServer: Server;
let mcpServer: Server;
let base = "";
let sign: (claims: Record<string, unknown>, opts?: { typ?: string; aud?: string; exp?: string }) => Promise<string>;
const apiCalls: { url: string; auth?: string; client?: string }[] = [];

const listen = (s: Server) =>
  new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "EdDSA", use: "sig" };
  jwksServer = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const jwksBase = await listen(jwksServer);

  apiServer = createServer((req, res) => {
    apiCalls.push({
      url: req.url ?? "",
      auth: req.headers.authorization,
      client: req.headers["x-agent-client"] as string | undefined,
    });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ success: true, data: [{ id: "cmp_1", name: "Welcome" }] }));
  });
  const apiBase = await listen(apiServer);

  // The handler needs the resource's own origin, which is the port it listens on.
  mcpServer = createServer();
  base = await listen(mcpServer);
  RESOURCE = `${base}/mcp`;
  const handler = createHttpHandler({
    resource: RESOURCE,
    issuer: ISSUER,
    apiBaseUrl: `${apiBase}/api/v1`,
    jwksUrl: `${jwksBase}/jwks`,
  });
  mcpServer.on("request", (req, res) => void handler(req, res));

  sign = (claims, opts = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "EdDSA", kid: "k1", typ: opts.typ ?? "at+jwt" })
      .setIssuer(ISSUER)
      .setAudience(opts.aud ?? RESOURCE)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? "15m")
      .sign(privateKey);
});

afterAll(() => {
  for (const s of [jwksServer, apiServer, mcpServer]) s?.close();
});

const CLAIMS = { sub: "u1", azp: "https://claude.ai/client.json", org_id: "org1", scope: "campaigns:read" };

const rpc = (token: string | null, method: string, params: unknown = {}, id = 1) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };

describe("hosted MCP server", () => {
  it("serves protected-resource metadata pointing at the backend issuer", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ["header"] });
      expect(body.scopes_supported).toContain("campaigns:send");
      expect(body.scopes_supported).not.toContain("forms:send");
    }
  });

  it("answers 401 with a challenge that starts the app's sign-in", async () => {
    const res = await rpc(null, "initialize", init);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it.each([
    ["for another resource", { aud: "https://elsewhere.test/mcp" }],
    ["that is a session JWT, not an access token", { typ: "JWT" }],
    ["that expired", { exp: "-1m" }],
  ])("refuses a token %s", async (_label, opts) => {
    const res = await rpc(await sign(CLAIMS, opts), "initialize", init);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("lets browser clients through CORS preflight and read the challenge", async () => {
    const res = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("offers only the dashboard tools, never the API-key email tools", async () => {
    const token = await sign(CLAIMS);
    const hello = await rpc(token, "initialize", init);
    expect(hello.status).toBe(200);
    expect((await hello.json()).result.serverInfo.name).toBe("onchainsuite");

    const list = await rpc(token, "tools/list", {}, 2);
    const names = (await list.json()).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["find_operations", "describe_operation", "run_read_operation", "run_send_operation"]),
    );
    expect(names).not.toContain("send_email");
  });

  it("forwards the member's token to the dashboard API", async () => {
    const token = await sign(CLAIMS);
    apiCalls.length = 0;
    const res = await rpc(token, "tools/call", { name: "run_read_operation", arguments: { name: "campaigns.list-campaigns" } }, 3);
    const body = await res.json();
    expect(body.result.isError).not.toBe(true);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0]).toMatchObject({ auth: `Bearer ${token}`, client: "onchainsuite-mcp-hosted" });
    expect(apiCalls[0].url).toMatch(/^\/api\/v1\/campaigns/);
  });

  it("keeps a send preview's confirm token across requests of one connection", async () => {
    const token = await sign({ ...CLAIMS, scope: "campaigns:send" });
    const preview = await rpc(
      token,
      "tools/call",
      { name: "run_send_operation", arguments: { name: "campaigns.launch-campaign", params: { id: "cmp_1" }, body: {} } },
      4,
    );
    const text = (await preview.json()).result.content[0].text as string;
    const confirm = /"confirm_token":\s*"([^"]+)"/.exec(text)?.[1];
    expect(confirm).toBeTruthy();

    apiCalls.length = 0;
    const sent = await rpc(
      token,
      "tools/call",
      {
        name: "run_send_operation",
        arguments: { name: "campaigns.launch-campaign", params: { id: "cmp_1" }, body: {}, confirm_token: confirm },
      },
      5,
    );
    expect((await sent.json()).result.isError).not.toBe(true);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].url).toBe("/api/v1/campaigns/cmp_1/launch");
  });

  it("answers 405 to GET on the endpoint: stateless, no stream to resume", async () => {
    const res = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${await sign(CLAIMS)}` } });
    expect(res.status).toBe(405);
  });

  it("refuses a big batch, and too many messages in a minute", async () => {
    const token = await sign({ ...CLAIMS, sub: "busy" });
    const batch = (n: number) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(Array.from({ length: n }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }))),
      });
    expect((await batch(21)).status).toBe(400);
    // Two windows' worth, so a minute that turns over midway cannot hide the limit.
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await batch(20)).status);
    expect(statuses[0]).toBe(200);
    expect(statuses).toContain(429);
    const other = await rpc(await sign({ ...CLAIMS, sub: "someone-else" }), "initialize", init);
    expect(other.status).toBe(200);
  });
});
