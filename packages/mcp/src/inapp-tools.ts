import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { PendingSends } from "./agent-tools.js";
import type { OnchainSuiteServer } from "./sdk.js";
import { call } from "./tools.js";

/**
 * In-app for web2 users (no wallet), addressed by the client's own user ID.
 * Secret-key (stdio) server only. Sending and erasing are two-step: the first
 * call returns a preview and a confirm_token, the second (same arguments plus
 * the token) acts.
 */

const CONFIRM_TTL_MS = 10 * 60_000;

// Factories, not shared instances: a reused zod schema is emitted as a JSON
// Schema `$ref`, which some MCP clients do not resolve.
const userId = () =>
  z
    .string()
    .min(1)
    .max(256)
    .describe("Your app's own user ID (never an email or phone number). Stored only as a keyed hash.");
const traits = () =>
  z
    .record(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .describe("Non-personal traits (plan, country, signup date). null removes one. Email, phone, name and address are refused.");

export function registerInappTools(
  server: McpServer,
  client: OnchainSuiteServer,
  options: { pending?: PendingSends } = {},
): void {
  const pending: PendingSends = options.pending ?? new Map();

  server.registerTool(
    "track_event",
    {
      title: "WRITE: track an event for a user",
      description:
        "WRITE. Records an event (e.g. plan_upgraded, checkout_abandoned) for a web2 in-app user by your user ID. " +
        "Journeys triggered by the event start, and segments built on events see it. Optional traits are merged first. " +
        "Names: lower-case letters, digits, _ . : -. Pass idempotency_key so a retried call records nothing twice.",
      inputSchema: {
        user_id: userId(),
        event: z.string().min(1).max(100),
        traits: traits().optional(),
        payload: z.record(z.unknown()).optional().describe("Event properties journeys can branch on; no personal data"),
        idempotency_key: z.string().max(256).optional(),
        occurred_at: z.string().optional().describe("ISO time, at most 7 days ago; default now"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) =>
      call(() =>
        client.inapp.track(a.user_id, a.event, {
          traits: a.traits,
          payload: a.payload,
          idempotencyKey: a.idempotency_key,
          occurredAt: a.occurred_at,
        }),
      ),
  );

  server.registerTool(
    "set_user_traits",
    {
      title: "WRITE: set a user's traits",
      description:
        "WRITE. Merges traits into a web2 in-app user's profile; null removes a trait. Segments and journey branches read them.",
      inputSchema: { user_id: userId(), traits: traits() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => call(() => client.inapp.setTraits(a.user_id, a.traits)),
  );

  server.registerTool(
    "set_user_subscription",
    {
      title: "WRITE: opt a user out of (or into) in-app messages",
      description:
        "WRITE. subscribed=false opts a web2 in-app user out: segments, campaigns and journeys skip them. " +
        "Only do this when the user asked for it. subscribed=true opts them back in.",
      inputSchema: { user_id: userId(), subscribed: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => call(() => client.inapp.setSubscription(a.user_id, a.subscribed)),
  );

  server.registerTool(
    "send_inapp",
    {
      title: "WRITE: send one in-app message (two steps)",
      description:
        "WRITE, reaches a real person. Sends one in-app message to a web2 user (user_id) or a wallet (wallet_address). " +
        "Two steps: call WITHOUT confirm_token to get a preview and a confirm_token; show the user the message and the " +
        "recipient; then call again with the same arguments plus confirm_token. For an audience, draft a campaign instead.",
      inputSchema: {
        user_id: userId().optional(),
        wallet_address: z.string().optional(),
        title: z.string().max(200).optional(),
        body: z.string().max(2000).optional(),
        template_id: z.string().optional().describe("A saved in-app template instead of title/body"),
        variables: z.record(z.string()).optional(),
        cta_label: z.string().max(60).optional(),
        cta_url: z.string().url().optional(),
        confirm_token: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ confirm_token, ...a }) => {
      if (!a.user_id === !a.wallet_address) {
        return fail("INVALID_INPUT", "Give exactly one of user_id or wallet_address.");
      }
      if (!a.template_id && !(a.title && a.body)) {
        return fail("INVALID_INPUT", "Give title and body, or template_id.");
      }
      const params = {
        ...(a.user_id ? { userId: a.user_id } : { walletAddress: a.wallet_address as string }),
        title: a.title,
        body: a.body,
        templateId: a.template_id,
        variables: a.variables,
        ctaLabel: a.cta_label,
        ctaUrl: a.cta_url,
      } as Parameters<OnchainSuiteServer["inapp"]["push"]>[0];
      return twoStep("send_inapp", a, confirm_token, { send: params }, () => client.inapp.push(params));
    },
  );

  server.registerTool(
    "erase_user",
    {
      title: "WRITE, DESTRUCTIVE: erase a user's data (two steps)",
      description:
        "WRITE, DESTRUCTIVE, cannot be undone. Erases everything held for a web2 in-app user: traits, events, journeys, devices " +
        "and message history (a GDPR / CCPA deletion request). Two steps: call WITHOUT confirm_token for a preview, " +
        "confirm with the user, then call again with confirm_token.",
      inputSchema: { user_id: userId(), confirm_token: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ confirm_token, ...a }) =>
      twoStep("erase_user", a, confirm_token, { erase: { userId: a.user_id } }, () =>
        client.inapp.eraseUser(a.user_id),
      ),
  );

  async function twoStep(
    name: string,
    args: unknown,
    confirmToken: string | undefined,
    preview: Record<string, unknown>,
    act: () => Promise<unknown>,
  ): Promise<CallToolResult> {
    const fingerprint = JSON.stringify([name, args]);
    const now = Date.now();
    for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
    if (!confirmToken) {
      const token = randomUUID();
      pending.set(token, { name, args: fingerprint, expires: now + CONFIRM_TTL_MS });
      return json({
        confirmation_required: true,
        confirm_token: token,
        expires_in_seconds: CONFIRM_TTL_MS / 1000,
        preview,
        next: `Show the user this. Only after they agree, call ${name} again with the same arguments and confirm_token.`,
      });
    }
    const p = pending.get(confirmToken);
    if (!p || p.name !== name || p.args !== fingerprint) {
      return fail(
        "CONFIRMATION_MISMATCH",
        "confirm_token is unknown, expired, or was issued for different arguments. Call again without confirm_token for a fresh preview.",
      );
    }
    pending.delete(confirmToken);
    return call(act);
  }
}

function json(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] };
}
