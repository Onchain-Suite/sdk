# OnchainSuite server SDKs: shared contract

Every server package (Node in `src/server`, plus Python, Go, PHP, Ruby, Rust
and Kotlin under `sdks/<lang>`) exposes the same surface with the same behaviour. Names
follow each language's conventions (`set_traits` in Python and Ruby,
`SetTraits` in Go, `setTraits` in PHP).

`sdks/contract/vectors.json` is the source of truth for signing and
verification. Every package's test suite loads that file (by relative path,
never a copy) and must pass every case. The Node SDK passes it too.

## Client

- Constructor: `apiKey` (required, `sk_live_…` or `sk_test_…`), optional
  `baseUrl` (default `https://api.onchainsuite.com/api/v1`), `timeout`
  (default 30 s), `maxRetries` (default 2).
- Env fallback when no key is passed: `ONCHAINSUITE_API_KEY`, and
  `ONCHAINSUITE_BASE_URL` for the base URL.
- Every request sends:
  - `Authorization: Bearer <apiKey>`
  - `Content-Type: application/json` (on requests with a body)
  - `Accept: application/json`
  - `User-Agent: onchainsuite-<lang>/<version>`
- Responses come wrapped as `{ "success": true, "data": … }`. Return `data`.
  If the body has no envelope, return the body as it is.
- Errors: any non-2xx response raises one error type (`OnchainSuiteError` or the
  language's idiom). This mapping matches the Node SDK (`src/server/errors.ts`)
  exactly. The error carries:
  - `status`: the HTTP status
  - `code`: `body.error.code` when it is a non-empty string. Otherwise use the
    status fallback: 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`,
    429 `RATE_LIMITED`, 5xx `INTERNAL_ERROR`, anything else `HTTP_ERROR`.
  - `message`: `body.error.message`, else `body.message`. If either one is an
    array, join it with "; ". If neither is a non-empty string, use
    `Request failed with status <status>`.
  - `details`: `body.error.details`. When that is itself an object with a
    `details` key and a `code` or `message` key (the API nests its own error
    object), use the inner `details` instead.
  - `requestId`: the first non-empty string among `body.meta.requestId`,
    `body.requestId` and the `x-request-id` header. If the value picked is
    `"unknown"`, `requestId` is unset (do not fall through to the next
    source; this is what Node does).
  - `retryAfter`: the `Retry-After` header, in seconds. It may be
    delay-seconds or an HTTP-date; for a date, use the seconds from now,
    rounded up, never below 0.
  - Network failures and timeouts use the codes `NETWORK_ERROR` and `TIMEOUT`.
- Retries happen at most `maxRetries` times:
  - Retry on 429 always.
  - Retry on 5xx, `NETWORK_ERROR` and `TIMEOUT` only for calls marked safe to
    repeat. Only `inapp.track` is marked safe.
  - Wait for the `Retry-After` header when present, capped at 30 s. Otherwise
    back off 0.5 s × 2^attempt, capped at 8 s, with ±25 % jitter.
- Never log or echo the API key. Error messages must not include it.

## `client.inapp`

| Method | HTTP | Body |
|---|---|---|
| `track(userId, event, traits?, payload?, idempotencyKey?, occurredAt?)` | `POST /inapp/events` | `{userId, event, traits?, payload?, idempotencyKey?, occurredAt}` |
| `setTraits(userId, traits)` | `PATCH /inapp/users/{userId}/traits` | `{traits}` (a null value removes the trait) |
| `setSubscription(userId, subscribed)` | `PUT /inapp/users/{userId}/subscription` | `{subscribed}` |
| `eraseUser(userId)` | `DELETE /inapp/users/{userId}` | none |
| `push(userId \| walletAddress, title?, body?, templateId?, variables?, ctaLabel?, ctaUrl?)` | `POST /inapp/push` | only the fields given |

Rules for these methods:

- **`occurredAt`:** when not given, stamp the current time as an ISO 8601 UTC
  string with milliseconds and `Z`. A date or time object is converted to that
  form. The server's default dedupe key includes this time, so a retry must
  resend the same value. Stamp it once, before the first attempt.
- **Omitted fields:** leave out every optional field that was not given. Never
  send `null` for one; `traits` values are the only place a `null` belongs.
- **`userId`:** trim it. It is required and must be at most 256 characters;
  check both before any network call, raising the language's
  argument/validation error. Percent-encode it in paths as a single path segment
  (RFC 3986 unreserved characters stay literal; everything else, `/` included,
  is encoded).
- **`push`:** require exactly one of `userId` and `walletAddress`, both
  non-empty after trimming. Otherwise raise a validation error with no request.

## `createUserToken(userId, signingSecret, expiresIn = 3600)`

- The result is a JWT in compact form, signed with HS256:
  - header: exactly `{"alg":"HS256","typ":"JWT"}`
  - payload: exactly `{"sub":…,"iat":…,"exp":…}`, keys in that order, with no
    spaces in either JSON object
  - every part is base64url with no padding
  - the HMAC key is the UTF-8 bytes of the secret
- Serialise non-ASCII user IDs as raw UTF-8 in the JSON, not as `\u` escapes.
  The second vector checks this.
- Validation:
  - `userId` follows the same rules as above.
  - The secret must match `^uis_(live|test)_`.
  - `expiresIn` must be a whole number from 1 to 2592000 (30 days).
- `iat` is the current Unix time in whole seconds. Tests inject a clock, so
  the API must allow overriding "now" (an optional parameter, or the
  language's clock idiom).

## `verifyWebhook(rawBody, signatureHeader, secret, tolerance = 300, now?)`

- The header is `X-OnChain-Signature: t=<unix>,v1=<hex>[,v1=<hex>…]`. Ignore
  any other scheme.
- `v1` is the lowercase hex of HMAC-SHA256 with the secret's UTF-8 bytes as
  the key, over `"<t>." + rawBody`, where `rawBody` is the exact bytes received.
- Validation:
  - Raise a verification error if the header is missing, has no `t=`, or has
    no valid `v1`.
  - Compare against every `v1` in constant time, with no early exit.
  - Reject when `|now - t| > tolerance`.
- Return the parsed JSON event.

## Each package

- **Layout:** `sdks/<lang>/` holds the package manifest, source, tests and a
  README. The README has install, quickstart (track, push, token, webhook) and
  the error codes.
- **Dependencies:** none at runtime beyond the standard library where the
  language allows it. Python: stdlib `urllib`. Go: `net/http`. PHP: ext-curl
  and ext-json. Ruby: `net/http`. Rust: `ureq` with `serde_json`, `hmac` and
  `sha2`. Kotlin: `java.net.http` and `javax.crypto`, with
  `kotlinx-serialization-json` for JSON.
- **Unit tests:**
  - every vector in `sdks/contract/vectors.json`
  - every method's method, path, headers and body, against a local fake HTTP
    server or an injected transport
  - error mapping (envelope, fallback code, `Retry-After`)
  - the 429 retry
  - client-side validation
- **Live test:** each package also ships `examples/live_check.<ext>`. It reads
  `ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and
  `ONCHAINSUITE_USER_SIGNING_SECRET`, then runs against staging:
  - track
  - track again with the same idempotency key, which must come back
    `deduplicated`
  - traits set and unset
  - unsubscribe, then resubscribe
  - a trait with `email`, which must raise code `PERSONAL_IDENTIFIER_REJECTED`
  - push to the user
  - erase
  - createUserToken

  It prints `PASS` or `FAIL` for each step and exits 1 on any failure. It
  never prints the key or secret.
- **Version:** `0.1.0`.
