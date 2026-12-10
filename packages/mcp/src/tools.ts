import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { OnchainSuiteError, type OnchainSuiteServer, type SendEmailParams } from "./sdk.js";

// Factories, not shared instances: a reused zod schema is emitted as a JSON
// Schema `$ref`, which some MCP clients do not resolve.
const recipients = () => z.union([z.string(), z.array(z.string())]);

const variables = () => z.record(z.unknown()).describe("Values for the template's {{ variables }}");

const templateRef = () =>
  z
    .object({
      id: z.string().describe("Template id or alias"),
      version: z.number().int().positive().optional().describe("Published version; defaults to the latest"),
      variables: variables().optional(),
    })
    .describe("Render a stored template instead of passing html/text");

const idempotencyKey = () =>
  z
    .string()
    .max(256)
    .optional()
    .describe(
      "Pass one derived from the thing being sent (e.g. order-42). A repeat with the same key sends nothing new, so a retried call is safe.",
    );

const templateVariable = () =>
  z
    .object({
      name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
      required: z.boolean().optional(),
      default: z.string().nullable().optional(),
    })
    .refine((v) => !(v.required && v.default != null), { message: "a required variable cannot have a default" });

// Base64 bytes or a public https URL that the API fetches. The server never
// reads local files, so a prompt-injected agent cannot use this tool to mail
// out whatever the machine running it can read.
const attachment = () =>
  z
    .object({
      filename: z.string(),
      content: z.string().optional().describe("Base64 file content"),
      path: z.string().regex(/^https:\/\//i, "https:// only").optional().describe("A public https:// URL the API fetches (max 10 MB)"),
      content_type: z.string().optional(),
      content_id: z.string().optional().describe("Reference inline from HTML as cid:<content_id>"),
    })
    .refine((a) => Boolean(a.content) !== Boolean(a.path), { message: "give exactly one of content or path" });

export interface ToolContext {
  client: OnchainSuiteServer;
  /** From the key's prefix: whether sends really go out. */
  environment: "live" | "test";
}

/**
 * Every tool, registered on `server`. Writes are labelled three ways: a
 * "WRITE" prefix in the title, the description's first sentence, and the MCP
 * annotations (`readOnlyHint: false`, `destructiveHint` for anything that
 * sends mail or changes what live sends render), so a client can ask before
 * running them.
 */
export function registerTools(server: McpServer, { client, environment }: ToolContext): void {
  const mode =
    environment === "live"
      ? "This server holds a LIVE key: the email is really delivered."
      : "This server holds a TEST key: the request is validated and logged, nothing is delivered.";

  server.registerTool(
    "send_email",
    {
      title: "WRITE: send an email",
      description:
        `WRITE, sends mail. ${mode} Sends one transactional email from a verified domain of the workspace. ` +
        "`to` may be email addresses, or ONE wallet (0x…, Solana) or ENS/SNS name, which resolves to the email its owner shared. " +
        "Give html/text, or `template` to render a stored template. `scheduled_at` (ISO 8601 with offset, ≤72 h) sends later.",
      inputSchema: {
        from: z.string().describe("Address or `Name <address>` on a verified domain"),
        to: recipients(),
        cc: recipients().optional(),
        bcc: recipients().optional(),
        reply_to: recipients().optional(),
        subject: z.string().optional().describe("Required unless `template` is given"),
        html: z.string().optional(),
        text: z.string().optional(),
        template: templateRef().optional(),
        attachments: z.array(attachment()).max(10).optional().describe("At most 10 files and 10 MB per email; at most 10 by path"),
        tags: z.record(z.string()).optional(),
        headers: z.record(z.string()).optional(),
        scheduled_at: z.string().optional(),
        idempotency_key: idempotencyKey(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ idempotency_key, ...params }) =>
      call(() => client.emails.send(params as SendEmailParams, { idempotencyKey: idempotency_key })),
  );

  server.registerTool(
    "send_otp",
    {
      title: "WRITE: send a one-time code",
      description:
        `WRITE, sends mail. ${mode} Emails a verification code in a layout shaped for Gmail's "Copy code" card ` +
        "(code in the subject, once in the body, an expiry line). You generate and verify the code; this only delivers it. " +
        "Sent now: there is no subject, html, headers or scheduled_at.",
      inputSchema: {
        from: z.string(),
        to: z.string().describe("Exactly one recipient: an email, a wallet, or an ENS/SNS name"),
        code: z.string().regex(/^[A-Za-z0-9]{4,10}$/).describe("4-10 letters or digits; digits recommended"),
        brand: z
          .string()
          .max(60)
          .regex(/^[^<>\r\n]*$/, "one line, no < or >")
          .refine((b) => !/\d{4,}/.test(b), "no run of 4 or more digits (it would read as a second code)")
          .describe("Product name as it should read in the subject"),
        expires_in_minutes: z.number().int().min(1).max(1440),
        purpose: z.enum(["sign_in", "sign_up", "verify_email", "reset_password", "confirm_action"]),
        link: z.string().regex(/^https:\/\//i, "https:// only").optional().describe("Must not contain the code"),
        locale: z.string().regex(/^en(-[A-Za-z]{2})?$/, "en or en-XX only").optional(),
        reply_to: recipients().optional(),
        tags: z.record(z.string()).optional().describe("At most 8; kind and purpose are set by the API"),
        template: templateRef().optional().describe("Your own OTP template; code, brand, expires_at and link are injected"),
        idempotency_key: idempotencyKey(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ idempotency_key, ...params }) =>
      call(() => client.emails.sendOtp(params, { idempotencyKey: idempotency_key })),
  );

  server.registerTool(
    "list_emails",
    {
      title: "List emails",
      description:
        "READ-ONLY. The workspace's emails, newest first, one page. No recipient addresses (use get_email for those). " +
        "Pass next_cursor back as cursor for the next page. A send_only key sees only the emails it sent.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
        status: z.enum(["queued", "scheduled", "sending", "sent", "delivered", "partially_failed", "failed", "canceled"]).optional(),
        environment: z.enum(["live", "test"]).optional(),
        tag: z.string().optional().describe("name:value"),
        wallet: z.string().optional(),
        created_after: z.string().optional(),
        created_before: z.string().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (params) => call(() => client.emails.list(params)),
  );

  server.registerTool(
    "get_email",
    {
      title: "Get an email",
      description: "READ-ONLY. Status, per-recipient delivery, the event timeline, template and attachment metadata of one email. Never the body.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => call(() => client.emails.get(id)),
  );

  server.registerTool(
    "cancel_email",
    {
      title: "WRITE: cancel a scheduled email",
      description: "WRITE. Cancels an email that is still `scheduled`; it will never be sent. Fails with EMAIL_NOT_SCHEDULED once it has been released.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => call(() => client.emails.cancel(id)),
  );

  server.registerTool(
    "list_templates",
    {
      title: "List templates",
      description: "READ-ONLY. Stored email templates, one page. `q` searches name and alias.",
      inputSchema: { q: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), cursor: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (params) => call(() => client.templates.list(params)),
  );

  server.registerTool(
    "get_template",
    {
      title: "Get a template",
      description: "READ-ONLY. A template's draft and latest published version number, or one published version with `version`.",
      inputSchema: { id: z.string().describe("Id or alias"), version: z.number().int().positive().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id, version }) => call(() => (version ? client.templates.version(id, version) : client.templates.get(id))),
  );

  const content = {
    subject: z.string(),
    html: z.string().optional(),
    text: z.string().optional(),
    variables: z.array(templateVariable()).optional(),
  };

  server.registerTool(
    "create_template",
    {
      title: "WRITE: create a template (draft)",
      description:
        "WRITE. Creates a template whose draft is this content. Nothing sends with it until publish_template. " +
        "Use {{ variable }} placeholders (HTML-escaped). Needs a read_write key.",
      inputSchema: { name: z.string(), alias: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional(), ...content },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (params) => call(() => client.templates.create(params)),
  );

  server.registerTool(
    "update_template",
    {
      title: "WRITE: edit a template's draft",
      description:
        "WRITE. Edits the draft only; live sends keep using the published version until publish_template. Needs a read_write key.",
      inputSchema: {
        id: z.string().describe("Id or alias"),
        name: z.string().optional(),
        alias: z.string().regex(/^[a-z0-9_-]{1,64}$/).nullable().optional().describe("null removes the alias"),
        subject: z.string().optional(),
        html: z.string().nullable().optional().describe("null clears the HTML body"),
        text: z.string().nullable().optional().describe("null clears the text body"),
        variables: z.array(templateVariable()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id, ...params }) => call(() => client.templates.update(id, params)),
  );

  server.registerTool(
    "validate_template",
    {
      title: "Preview a template",
      description:
        "READ-ONLY, sends nothing. Renders the DRAFT, or a published `version`, with `variables` and returns subject/html/text plus " +
        "missing and unknown variables and warnings (e.g. an OTP template whose subject lacks the code).",
      inputSchema: { id: z.string(), variables: variables().optional(), version: z.number().int().positive().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id, ...params }) => call(() => client.templates.validate(id, params)),
  );

  server.registerTool(
    "publish_template",
    {
      title: "WRITE: publish a template",
      description:
        "WRITE, changes live mail. Freezes the draft as the next immutable version; every send that does not pin a version uses it " +
        "from now on. An unchanged draft returns the latest version instead of a new one. Validate first. Needs a read_write key.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ id }) => call(() => client.templates.publish(id)),
  );
}

/** Data as JSON text; an API error as an `isError` result the model can read and act on. */
export async function call(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: "text", text: JSON.stringify(data ?? null, null, 2) }] };
  } catch (e) {
    if (e instanceof OnchainSuiteError) {
      const error = {
        code: e.code,
        message: e.message,
        status: e.status,
        details: e.details ?? null,
        request_id: e.requestId ?? null,
        retry_after: e.retryAfter ?? null,
        ...(hint(e) ? { hint: hint(e) } : {}),
      };
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }] };
    }
    const message = e instanceof Error ? e.message : String(e);
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "INVALID_INPUT", message } }) }] };
  }
}

function hint(e: OnchainSuiteError): string | undefined {
  switch (e.code) {
    case "FORBIDDEN":
      return "This key's scope does not allow the call. send_only keys can send and read but not write templates. " +
        "Dashboard operations need agent scopes on the key (details.required names the one missing).";
    case "TEMPLATE_NOT_PUBLISHED":
      return "Publish the template (publish_template) before sending with it.";
    case "TEMPLATE_VARIABLE_MISSING":
      return "Pass the variables listed in details.missing; validate_template shows what a template needs.";
    case "TEMPLATE_ALIAS_TAKEN":
      return "Another template already uses this alias; pick another or update that template.";
    case "ATTACHMENT_FETCH_FAILED":
      return "The API could not fetch an attachment path (details.reason). Use a public https URL that answers directly, without redirects.";
    case "ATTACHMENTS_TOO_LARGE":
      return "At most 10 MB per email and 20 MB per request.";
    case "DOMAIN_NOT_VERIFIED":
      return "`from` must be on a domain verified in the workspace (Dashboard → Domains).";
    case "RATE_LIMITED":
    case "DAILY_LIMIT_EXCEEDED":
      return "Wait retry_after seconds before trying again.";
    default:
      return undefined;
  }
}
