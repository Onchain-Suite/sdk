/**
 * `@onchainsuite/sdk/server` — the server-side client (secret `sk_…` keys).
 *
 * A separate entry point on purpose: nothing here is imported by the browser
 * build (`@onchainsuite/sdk`, `inapp.js`), so a secret-key client cannot end
 * up in a page bundle by accident.
 */
import { AgentApi } from "./agent-api/index.js";
import { Emails } from "./emails.js";
import { HttpClient, type ServerClientOptions } from "./http.js";
import { InApp } from "./inapp.js";
import { Settings } from "./settings.js";
import { Templates } from "./templates.js";

export { AgentApi, AGENT_CATALOG, agentCallLevel } from "./agent-api/index.js";
export type {
  AgentArea,
  AgentLevel,
  AgentOperation,
  AgentCatalog,
  AgentCallArgs,
} from "./agent-api/index.js";
export { Emails } from "./emails.js";
export { Templates } from "./templates.js";
export { Settings } from "./settings.js";
export { InApp, createUserToken } from "./inapp.js";
export type {
  InAppPushParams,
  InAppTraitValue,
  TrackEventOptions,
  TrackEventResult,
  UserTokenOptions,
} from "./inapp.js";
export { checkOtp } from "./otp.js";
export { OnchainSuiteError } from "./error-base.js";
export type { OnchainSuiteErrorInit } from "./error-base.js";
export * from "./error-classes.js";
export {
  attachmentFromBytes,
  attachmentFromFile,
  attachmentFromUrl,
  guessContentType,
  BLOCKED_ATTACHMENT_EXTENSIONS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_REQUEST_ATTACHMENT_BYTES,
  MAX_REQUEST_ATTACHMENT_PATHS,
  checkRequestAttachments,
} from "./attachments.js";
export type { AttachmentOptions } from "./attachments.js";
export { DEFAULT_BASE_URL } from "./http.js";
export type { FetchLike, ServerClientOptions } from "./http.js";
export {
  verifyWebhook,
  WebhookVerificationError,
  SIGNATURE_HEADER,
  DEFAULT_TOLERANCE_SECONDS,
} from "./webhooks.js";
export type {
  EmailWebhookData,
  EmailWebhookType,
  HeadersLike,
  VerifyWebhookOptions,
  WebhookEvent,
} from "./webhooks.js";
export type * from "./types.js";

export class OnchainSuiteServer {
  readonly emails: Emails;
  readonly templates: Templates;
  readonly settings: Settings;
  /** In-app for web2 users: events, traits, opt-out, erasure and push by user ID. */
  readonly inapp: InApp;
  /** The dashboard API for agent keys: campaigns, automations, audience, forms, intelligence… */
  readonly agent: AgentApi;

  /**
   * @param apiKey a secret key (`sk_live_…` / `sk_test_…`). Defaults to the
   *   `ONCHAINSUITE_API_KEY` environment variable.
   */
  constructor(apiKey?: string, options: ServerClientOptions = {}) {
    const key = apiKey ?? readEnvKey();
    if (!key) {
      throw new Error(
        "OnchainSuite: pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY",
      );
    }
    if (key.startsWith("sk_live_") && isBrowser()) {
      throw new Error(
        "OnchainSuite: a live secret key (sk_live_…) must never run in a browser — " +
          "anyone who opens the page can read it and send mail as you. " +
          "Call the Email API from your server and rotate this key.",
      );
    }
    const http = new HttpClient(key, options);
    this.emails = new Emails(http);
    this.templates = new Templates(http);
    this.settings = new Settings(http);
    this.inapp = new InApp(http);
    this.agent = new AgentApi(http, options.agentClient);
  }
}

function readEnvKey(): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return p?.env?.ONCHAINSUITE_API_KEY || undefined;
}

function isBrowser(): boolean {
  const g = globalThis as { window?: { document?: unknown } };
  return typeof g.window !== "undefined" && typeof g.window.document !== "undefined";
}
