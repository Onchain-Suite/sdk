export interface OnchainSuiteErrorInit {
  code: string;
  message: string;
  status: number;
  details?: unknown;
  requestId?: string;
  retryAfter?: number;
  cause?: unknown;
}

/**
 * Every failed API call rejects with an {@link OnchainSuiteError}.
 *
 * `code` is the API's machine-readable code (`RATE_LIMITED`,
 * `DOMAIN_NOT_VERIFIED`, …) — branch on it, never on `message`. Two codes are
 * produced by the client itself rather than the API: `NETWORK_ERROR` (the
 * request never got an HTTP answer) and `TIMEOUT`. Both have `status` 0.
 */
export class OnchainSuiteError extends Error {
  readonly code: string;
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number;
  /** The API's `details` object (`field`, `index`, `now`, `latest`, …). */
  readonly details: unknown;
  /** Quote this when contacting support. */
  readonly requestId: string | undefined;
  /** Seconds the API asked us to wait (`Retry-After`), on a 429 or 503. */
  readonly retryAfter: number | undefined;

  constructor(init: OnchainSuiteErrorInit) {
    super(init.message);
    this.name = "OnchainSuiteError";
    this.code = init.code;
    this.status = init.status;
    this.details = init.details;
    this.requestId = init.requestId;
    this.retryAfter = init.retryAfter;
    if (init.cause !== undefined) {
      (this as { cause?: unknown }).cause = init.cause;
    }
  }
}
