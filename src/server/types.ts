/**
 * Shapes of the Email API, kept in the API's own snake_case so what you read
 * in the HTTP docs is exactly what you type here.
 */

/**
 * A recipient: an email address (`ada@example.com` or `Ada <ada@example.com>`),
 * an EVM wallet (`0x…`), or a Solana wallet (base58). Name-service names
 * (`vitalik.eth`, `toly.sol`) are accepted by the type and will be by the API
 * once it resolves them.
 */
export type Recipient = string;

export type Tag = { name: string; value: string };

/**
 * A file to attach. Give the bytes (`content`, base64) or a public `https://`
 * URL the API fetches (`path`; no redirects, 5 s, 10 MB). Per email: at most
 * 10 files and 10 MB after decoding. Per request (a batch): at most 10 files
 * by `path` and 20 MB in all. Executables and scripts (`.exe`, `.js`, `.ps1`,
 * …) are refused. `filename`: ≤ 255 characters, no `/`, `\`, `"` or control
 * characters.
 * Build one from a file or bytes with {@link attachmentFromFile} /
 * {@link attachmentFromBytes}.
 */
export type Attachment = {
  filename: string;
  /** MIME type. Inferred by the API from the filename when omitted. */
  content_type?: string;
  /** Set to reference the file inline from the HTML as `cid:<content_id>`. */
  content_id?: string;
} & ({ content: string; path?: never } | { path: string; content?: never });

/**
 * Render a stored template instead of passing `html`/`text`. `id` is the
 * template's id or alias; `version` defaults to the latest published one.
 */
export interface TemplateRef {
  id: string;
  version?: number;
  variables?: Record<string, unknown>;
}

export interface SendEmailParams {
  /** `address` or `Name <address>`, on a verified domain of your workspace. */
  from: string;
  to: Recipient | Recipient[];
  cc?: Recipient | Recipient[];
  bcc?: Recipient | Recipient[];
  reply_to?: string | string[];
  /** Required unless `template` is given; with a template it overrides the template's subject. */
  subject?: string;
  html?: string;
  text?: string;
  /** In place of `html`/`text`. */
  template?: TemplateRef;
  /** @deprecated Legacy alias of `template.id`; prefer `template`. */
  template_id?: string;
  /** @deprecated Legacy alias of `template.variables`; prefer `template`. */
  variables?: Record<string, unknown>;
  attachments?: Attachment[];
  headers?: Record<string, string>;
  tags?: Tag[] | Record<string, string>;
  /**
   * Send later: an ISO 8601 timestamp WITH an offset (`Z` or `+01:00`), or a
   * `Date`. Up to 72 hours ahead. Omit or `null` to send now.
   */
  scheduled_at?: string | Date | null;
}

export interface RequestOptions {
  /**
   * Same key + same body within 24 h returns the original id and sends
   * nothing. Also what makes a POST safe for the client to retry.
   */
  idempotencyKey?: string;
}

export type EmailStatus =
  | "queued"
  | "scheduled"
  | "sending"
  | "sent"
  | "delivered"
  | "partially_failed"
  | "failed"
  | "canceled";

export type RecipientStatus =
  | "queued"
  | "sent"
  | "delivered"
  | "bounced"
  | "complained"
  | "failed"
  | "suppressed"
  | "canceled";

export type Environment = "live" | "test";

export interface EmailRecipient {
  id: string;
  kind: "to" | "cc" | "bcc";
  /** What you addressed: for `type: "wallet"`, the wallet — never the email it resolved to. */
  address: string;
  type: "email" | "wallet" | (string & {});
  status: RecipientStatus;
  last_event_at: string | null;
}

export interface Bounce {
  type: "hard" | "soft" | "undetermined";
  subtype: string | null;
}

export interface EmailEvent {
  type:
    | "sent"
    | "delivered"
    | "delivery_delayed"
    | "bounced"
    | "complained"
    | "failed"
    | "suppressed"
    | (string & {});
  recipient_id: string;
  created_at: string;
  bounce?: Bounce;
}

/** Attachment metadata on `GET /emails/:id`. The content is never returned. */
export interface AttachmentInfo {
  filename: string;
  /** Bytes. */
  size: number;
  content_type: string;
  /** Set for an inline part (`cid:`). */
  content_id?: string | null;
}

export interface Email {
  id: string;
  environment: Environment;
  from: string;
  subject: string;
  created_at: string;
  status: EmailStatus;
  scheduled_at: string | null;
  failure_reason?: string | null;
  tags: Tag[];
  recipients: EmailRecipient[];
  events: EmailEvent[];
  /** The template's id (even when sent by alias), or `null` for an html/text send. */
  template_id?: string | null;
  template_version?: number | null;
  attachments?: AttachmentInfo[];
  /** `true` once the body (and attachments) passed the workspace's retention. */
  body_purged?: boolean;
}

/** One row of `emails.list()`. The list may omit the per-recipient events. */
export type EmailSummary = Omit<Email, "events" | "recipients"> & {
  recipients?: EmailRecipient[];
  [key: string]: unknown;
};

export interface ListEmailsParams {
  limit?: number;
  /** `next_cursor` from the previous page. */
  cursor?: string;
  status?: EmailStatus;
  environment?: Environment;
  created_after?: string | Date;
  created_before?: string | Date;
  tag?: string;
  /** Only emails addressed to this wallet. */
  wallet?: string;
}

export interface EmailListPage {
  data: EmailSummary[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface UpdateEmailParams {
  scheduled_at: string | Date;
}

export interface CreatedEmail {
  id: string;
}

export interface RescheduledEmail {
  id: string;
  status: "scheduled";
  scheduled_at: string;
}

export interface CanceledEmail {
  id: string;
  status: "canceled";
}

// ── One-time codes ──────────────────────────────────────────────────────────

export type OtpPurpose =
  | "sign_in"
  | "sign_up"
  | "verify_email"
  | "reset_password"
  | "confirm_action";

/**
 * `POST /emails/otp`. The API renders a layout shaped for Gmail's "Copy code"
 * card (code in the subject, once in the body, on its own line, with an
 * expiry line), unless you pass your own `template`. A code is always sent
 * now: there is no `scheduled_at`, `subject`, `html`, `text` or `headers`.
 * `emails.sendOtp()` checks every rule below before calling the API.
 */
export interface SendOtpParams {
  from: string;
  /** Exactly one recipient: an email, a wallet, or an ENS/SNS name. */
  to: Recipient;
  /** 4–10 characters, `[A-Za-z0-9]`. Digits are recognised best. You generate and verify it. */
  code: string;
  /**
   * Your product name as it reads in the subject. ≤ 60 characters, one line,
   * no `<` or `>`, and no run of 4+ digits (it would look like a second code).
   */
  brand: string;
  /** 1–1440. */
  expires_in_minutes: number;
  purpose: OtpPurpose;
  /** Optional `https://` link shown below the code. It must not contain the code. */
  link?: string;
  /** `en` or `en-XX` only; other locales are refused rather than sent in English. */
  locale?: string;
  reply_to?: string | string[];
  /** At most 8; `kind` and `purpose` are set by the API and reserved. */
  tags?: Tag[] | Record<string, string>;
  /** Your own template; `code`, `brand`, `purpose`, `expires_in_minutes`, `expires_at` and `link` are injected and win. */
  template?: TemplateRef;
}

// ── Templates ───────────────────────────────────────────────────────────────

/**
 * A declared variable. Names are `[A-Za-z_][A-Za-z0-9_]{0,63}`. `required`
 * and a non-null `default` are exclusive: a required variable has no default.
 */
export interface TemplateVariable {
  name: string;
  required?: boolean;
  default?: string | null;
}

/** The editable content of a template, and of each published version. */
export interface TemplateContent {
  subject: string;
  html?: string | null;
  text?: string | null;
  variables?: TemplateVariable[];
}

export interface CreateTemplateParams extends TemplateContent {
  name: string;
  /** `[a-z0-9-_]{1,64}`, unique in the workspace. Usable wherever an id is. */
  alias?: string;
}

/**
 * `PATCH` edits the draft only; sends keep using the published version until
 * you publish. `alias: null` removes the alias; `html: null` / `text: null`
 * clear that body.
 */
export interface UpdateTemplateParams {
  name?: string;
  alias?: string | null;
  subject?: string;
  html?: string | null;
  text?: string | null;
  variables?: TemplateVariable[];
}

export interface Template {
  id: string;
  name: string;
  alias?: string | null;
  /** On `get`/`create`/`update`. List rows carry `subject` instead. */
  draft?: TemplateContent;
  /** List rows only: the draft's subject. */
  subject?: string;
  /** Latest published version number, or `null` before the first publish. */
  latest_version?: number | null;
  /** When the latest version was published. */
  published_at?: string | null;
  created_at?: string;
  updated_at?: string;
  archived_at?: string | null;
  [key: string]: unknown;
}

/** `versions/:n` returns all of it; rows of the versions list carry `version`, `subject`, `created_at`, `published_at`. */
export interface TemplateVersion extends TemplateContent {
  version: number;
  template_id?: string;
  created_at?: string;
  published_at?: string;
  [key: string]: unknown;
}

export interface ListTemplatesParams {
  limit?: number;
  cursor?: string;
  /** Search by name or alias. */
  q?: string;
}

export interface Page<T> {
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface ListTemplateVersionsParams {
  limit?: number;
  /** `next_cursor` from the previous page. */
  cursor?: string | number;
}

export interface ValidateTemplateParams {
  variables?: Record<string, unknown>;
  /** Render this published version. Omitted, the DRAFT is rendered (a send without a version uses the latest published one). */
  version?: number;
}

/** A render preview. Nothing is sent. */
export interface TemplateValidation {
  /** The version rendered, or `null` for the draft. */
  version?: number | null;
  subject: string;
  html: string | null;
  text: string | null;
  /** Required variables you did not pass. */
  missing: string[];
  /** Variables you passed that the template neither declares nor uses (a send ignores them). */
  unknown: string[];
  /** e.g. an OTP template whose subject lacks the code. */
  warnings: Array<string | { code?: string; message: string; [key: string]: unknown }>;
}

/** `DELETE /emails/templates/:idOrAlias`. */
export interface ArchivedTemplate {
  id: string;
  archived_at: string;
}

// ── Settings ────────────────────────────────────────────────────────────────

/** The workspace's retention (`GET`/`PATCH /emails/settings`). */
export interface EmailSettings {
  /** 1–30, default 30: the sealed body and attachments are deleted after this. */
  body_retention_days: number;
  /** 30–365, default 365: the email, its recipients and timeline are deleted after this. */
  log_retention_days: number;
}
