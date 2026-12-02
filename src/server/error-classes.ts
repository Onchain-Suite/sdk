/**
 * One error class per API `error.code`, so you can branch with `instanceof`:
 *
 * ```ts
 * catch (e) {
 *   if (e instanceof TemplateVariableMissingError) showMissing(e.details);
 *   else if (e instanceof RateLimitedError) retryIn(e.retryAfter);
 *   else throw e;
 * }
 * ```
 *
 * Every class extends {@link OnchainSuiteError}, so `err.code` keeps working,
 * and a code this version of the SDK does not know yet arrives as a plain
 * `OnchainSuiteError` with that `code`.
 */
import { OnchainSuiteError, type OnchainSuiteErrorInit } from "./error-base.js";

/** `VALIDATION_FAILED` — 422: payload shape; `details.field` names it (`details.index` in a batch). */
export class ValidationFailedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "ValidationFailedError";
  }
}

/** `SCHEDULED_AT_INVALID` — 422: `scheduled_at` is not ISO 8601 with an offset. */
export class ScheduledAtInvalidError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "ScheduledAtInvalidError";
  }
}

/** `SCHEDULED_AT_IN_PAST` — 422: `scheduled_at` is more than 60 s ago; `details.now` is the API clock. */
export class ScheduledAtInPastError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "ScheduledAtInPastError";
  }
}

/** `SCHEDULED_AT_TOO_FAR` — 422: `scheduled_at` is more than 72 h ahead; `details.latest`. */
export class ScheduledAtTooFarError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "ScheduledAtTooFarError";
  }
}

/** `IDEMPOTENCY_KEY_REUSED` — 409: the key was used in the last 24 h with a different body. */
export class IdempotencyKeyReusedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "IdempotencyKeyReusedError";
  }
}

/** `DOMAIN_NOT_VERIFIED` — 403: `from` is not on a verified domain of the workspace. */
export class DomainNotVerifiedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "DomainNotVerifiedError";
  }
}

/** `SENDER_IDENTITY_NOT_READY` — 422: the domain is verified but SES has not verified it yet; `details.domain`. */
export class SenderIdentityNotReadyError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "SenderIdentityNotReadyError";
  }
}

/** `RECIPIENT_TYPE_NOT_SUPPORTED_YET` — 422: a name service the API does not resolve. */
export class RecipientTypeNotSupportedYetError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "RecipientTypeNotSupportedYetError";
  }
}

/** `RECIPIENT_NOT_RESOLVABLE` — 422: a wallet or name with no shared email; `details.unresolvable`. */
export class RecipientNotResolvableError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "RecipientNotResolvableError";
  }
}

/** `SENDING_SUSPENDED` — 403: sending is suspended for the workspace; `details.reason`. */
export class SendingSuspendedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "SendingSuspendedError";
  }
}

/** `ACCOUNT_SENDING_REJECTED` — 403: the workspace was rejected in sending review. */
export class AccountSendingRejectedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AccountSendingRejectedError";
  }
}

/** `ACCOUNT_PENDING_APPROVAL` — 403: the workspace is in review and over its daily allowance. */
export class AccountPendingApprovalError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AccountPendingApprovalError";
  }
}

/** `ALL_RECIPIENTS_SUPPRESSED` — 422: every recipient bounced or complained before. */
export class AllRecipientsSuppressedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AllRecipientsSuppressedError";
  }
}

/** `DAILY_LIMIT_EXCEEDED` — 429: the workspace's live recipients for the UTC day are used up. */
export class DailyLimitExceededError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "DailyLimitExceededError";
  }
}

/** `RATE_LIMITED` — 429: the per-key token bucket is empty; see `retryAfter`. */
export class RateLimitedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "RateLimitedError";
  }
}

/** `SEND_UNAVAILABLE` — 503: stored but could not be queued; safe to retry. */
export class SendUnavailableError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "SendUnavailableError";
  }
}

/** `EMAIL_NOT_SCHEDULED` — 409: reschedule/cancel of an email no longer `scheduled`; `details.status`. */
export class EmailNotScheduledError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "EmailNotScheduledError";
  }
}

/** `TEMPLATE_NOT_FOUND` — 404: no such template id or alias (or it is archived). */
export class TemplateNotFoundError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TemplateNotFoundError";
  }
}

/** `TEMPLATE_NOT_PUBLISHED` — 422: the template has no published version to send. */
export class TemplateNotPublishedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TemplateNotPublishedError";
  }
}

/** `TEMPLATE_VARIABLE_MISSING` — 422: a required variable was not passed; `details.missing`. */
export class TemplateVariableMissingError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TemplateVariableMissingError";
  }
}

/** `TEMPLATE_ALIAS_TAKEN` — 409: another live template in the workspace has this alias. */
export class TemplateAliasTakenError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TemplateAliasTakenError";
  }
}

/** `TEMPLATE_PUBLISH_CONFLICT` — 409: two publishes raced; retry (`templates.publish` retries it once for you). */
export class TemplatePublishConflictError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TemplatePublishConflictError";
  }
}

/** `TEST_RECIPIENT_NOT_MEMBER` — 422: a dashboard test send to someone who is not an active member of the workspace. */
export class TestRecipientNotMemberError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TestRecipientNotMemberError";
  }
}

/** `ATTACHMENT_TYPE_BLOCKED` — 422: an executable or script attachment; `details.extension`. */
export class AttachmentTypeBlockedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AttachmentTypeBlockedError";
  }
}

/** `ATTACHMENTS_TOO_LARGE` — 422: over 10 MB for one email or 20 MB across a request; `details.bytes`, `details.limit`. */
export class AttachmentsTooLargeError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AttachmentsTooLargeError";
  }
}

/** `ATTACHMENT_FETCH_FAILED` — 422: an attachment `path` could not be fetched; `details.reason` (`blocked_address`, `dns_failed`, `timeout`, `too_large`, `http_status`, `redirect`, `connection_failed`). */
export class AttachmentFetchFailedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "AttachmentFetchFailedError";
  }
}

/** `NOT_FOUND` — 404: no such resource in the workspace (or not visible to this key). */
export class NotFoundError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "NotFoundError";
  }
}

/** `UNAUTHORIZED` — 401: the key is missing, malformed or revoked. */
export class UnauthorizedError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "UnauthorizedError";
  }
}

/** `FORBIDDEN` — 403: the key's scope does not allow this call. */
export class ForbiddenError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "ForbiddenError";
  }
}

/** `INTERNAL_ERROR` — 5xx with no code of its own. */
export class InternalErrorError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "InternalErrorError";
  }
}

/** `NETWORK_ERROR` — Client-side: no HTTP answer arrived (`status` 0). */
export class NetworkErrorError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "NetworkErrorError";
  }
}

/** `TIMEOUT` — Client-side: the attempt exceeded `timeoutMs` (`status` 0). */
export class TimeoutError extends OnchainSuiteError {
  constructor(init: OnchainSuiteErrorInit) {
    super(init);
    this.name = "TimeoutError";
  }
}

/** `error.code` → its class. Exported so tooling (the CLI, the MCP server) can list them. */
export const ERROR_CLASSES: Readonly<Record<string, new (init: OnchainSuiteErrorInit) => OnchainSuiteError>> = Object.freeze({
  VALIDATION_FAILED: ValidationFailedError,
  SCHEDULED_AT_INVALID: ScheduledAtInvalidError,
  SCHEDULED_AT_IN_PAST: ScheduledAtInPastError,
  SCHEDULED_AT_TOO_FAR: ScheduledAtTooFarError,
  IDEMPOTENCY_KEY_REUSED: IdempotencyKeyReusedError,
  DOMAIN_NOT_VERIFIED: DomainNotVerifiedError,
  SENDER_IDENTITY_NOT_READY: SenderIdentityNotReadyError,
  RECIPIENT_TYPE_NOT_SUPPORTED_YET: RecipientTypeNotSupportedYetError,
  RECIPIENT_NOT_RESOLVABLE: RecipientNotResolvableError,
  SENDING_SUSPENDED: SendingSuspendedError,
  ACCOUNT_SENDING_REJECTED: AccountSendingRejectedError,
  ACCOUNT_PENDING_APPROVAL: AccountPendingApprovalError,
  ALL_RECIPIENTS_SUPPRESSED: AllRecipientsSuppressedError,
  DAILY_LIMIT_EXCEEDED: DailyLimitExceededError,
  RATE_LIMITED: RateLimitedError,
  SEND_UNAVAILABLE: SendUnavailableError,
  EMAIL_NOT_SCHEDULED: EmailNotScheduledError,
  TEMPLATE_NOT_FOUND: TemplateNotFoundError,
  TEMPLATE_NOT_PUBLISHED: TemplateNotPublishedError,
  TEMPLATE_VARIABLE_MISSING: TemplateVariableMissingError,
  TEMPLATE_ALIAS_TAKEN: TemplateAliasTakenError,
  TEMPLATE_PUBLISH_CONFLICT: TemplatePublishConflictError,
  TEST_RECIPIENT_NOT_MEMBER: TestRecipientNotMemberError,
  ATTACHMENT_TYPE_BLOCKED: AttachmentTypeBlockedError,
  ATTACHMENTS_TOO_LARGE: AttachmentsTooLargeError,
  ATTACHMENT_FETCH_FAILED: AttachmentFetchFailedError,
  NOT_FOUND: NotFoundError,
  UNAUTHORIZED: UnauthorizedError,
  FORBIDDEN: ForbiddenError,
  INTERNAL_ERROR: InternalErrorError,
  NETWORK_ERROR: NetworkErrorError,
  TIMEOUT: TimeoutError,
});

/** Builds the most specific error for `init.code`. */
export function createError(init: OnchainSuiteErrorInit): OnchainSuiteError {
  const Cls = Object.prototype.hasOwnProperty.call(ERROR_CLASSES, init.code)
    ? ERROR_CLASSES[init.code]
    : OnchainSuiteError;
  return new Cls(init);
}
