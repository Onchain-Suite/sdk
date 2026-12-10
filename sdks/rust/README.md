# onchainsuite (Rust)

The OnchainSuite server SDK for Rust: in-app events and messages for web2
users, user tokens for the browser SDK, and webhook verification. Blocking
(synchronous) client built on `ureq` with rustls.

Use it on your server only. It needs a secret API key (`sk_live_…` or
`sk_test_…`); an `sk_test_` key validates every call and writes nothing.

## Install

```toml
[dependencies]
onchainsuite = "0.1"
serde_json = "1"
```

## Quickstart

```rust
use onchainsuite::{Client, PushParams, TrackOptions};
use serde_json::json;

fn main() -> Result<(), onchainsuite::Error> {
    // Reads ONCHAINSUITE_API_KEY (and ONCHAINSUITE_BASE_URL when set).
    let client = Client::from_env()?;
    // Or: Client::new("sk_test_…").base_url("https://…").timeout(Duration::from_secs(10)).max_retries(2)

    // Track an event. Matching journeys start.
    client.inapp().track(
        "user_123",
        "plan_upgraded",
        TrackOptions {
            traits: Some(json!({ "plan": "pro" }).as_object().unwrap().clone()),
            idempotency_key: Some("upgrade-user_123-2026-12".into()),
            ..Default::default()
        },
    )?;

    // Traits: a null value removes one.
    client.inapp().set_traits("user_123", json!({ "trial": null }).as_object().unwrap().clone())?;

    // Opt out of in-app messages, or back in.
    client.inapp().set_subscription("user_123", false)?;

    // Push one message, to a user ID or a wallet (exactly one).
    client.inapp().push(PushParams {
        user_id: Some("user_123".into()),
        title: Some("Welcome to Pro".into()),
        body: Some("Your new features are ready.".into()),
        ..Default::default()
    })?;

    // Erase everything held for a user. Cannot be undone.
    client.inapp().erase_user("user_123")?;
    Ok(())
}
```

Every call returns `Result<serde_json::Value, onchainsuite::Error>`, with the
API's `{ "success": true, "data": … }` envelope already unwrapped.

`track` stamps `occurredAt` (ISO 8601 UTC with milliseconds) once, before the
first attempt, so a retried request dedupes. Pass `occurred_at:
Some(SystemTime.into())` or an ISO string to set it yourself.

Personal data is refused: traits and payloads with email, phone, name or
address fields fail with `PERSONAL_IDENTIFIER_REJECTED`.

### User tokens

Sign a token on your server for the browser SDK's
`identify({ userId, userToken })`. Never ship the signing secret to a browser.

```rust
use onchainsuite::{create_user_token, TokenOptions};

let secret = std::env::var("ONCHAINSUITE_USER_SIGNING_SECRET").unwrap(); // uis_live_… / uis_test_…
let token = create_user_token("user_123", &secret, TokenOptions::default())?; // 1 hour
let short = create_user_token("user_123", &secret, TokenOptions { expires_in: Some(600), now: None })?;
```

`expires_in` must be 1 to 2,592,000 seconds (30 days).

### Webhooks

Pass the raw request body, exactly as received, and the
`X-OnChain-Signature` header value (`""` when it is absent).

```rust
use onchainsuite::{verify_webhook, VerifyOptions};

fn handle(raw_body: &[u8], signature: &str, secret: &str) -> Result<(), onchainsuite::Error> {
    let event = verify_webhook(raw_body, signature, secret, VerifyOptions::default())?; // 300 s tolerance
    println!("{} {}", event["type"], event["id"]);
    Ok(())
}
```

## Errors

Every failure is an `onchainsuite::Error`:

- `Error::Api(Box<ApiError>)`: a non-2xx response, a network failure or a timeout.
- `Error::Validation(String)`: an argument refused before any request (code
  `VALIDATION_ERROR`).
- `Error::WebhookVerification(String)`: a missing, malformed, wrong or stale
  signature (code `WEBHOOK_VERIFICATION_FAILED`).

The accessors `status()`, `code()`, `message()`, `details()`, `request_id()`
and `retry_after()` work on every variant.

| Code | When |
|---|---|
| the API's `error.code` | whenever the API sends one, e.g. `PERSONAL_IDENTIFIER_REJECTED` |
| `UNAUTHORIZED` | 401 with no code |
| `FORBIDDEN` | 403 with no code |
| `NOT_FOUND` | 404 with no code |
| `RATE_LIMITED` | 429 with no code |
| `INTERNAL_ERROR` | 5xx with no code |
| `HTTP_ERROR` | any other status with no code |
| `NETWORK_ERROR` | the connection failed (status 0) |
| `TIMEOUT` | no answer within the timeout (status 0) |
| `VALIDATION_ERROR` | client-side validation |
| `WEBHOOK_VERIFICATION_FAILED` | webhook verification |

## Retries

At most `max_retries` (default 2). A 429 is always retried. A 5xx, a network
error or a timeout is retried only for `track`, which the server dedupes. The
wait follows `Retry-After` (seconds or an HTTP-date), capped at 30 s;
otherwise 0.5 s × 2^attempt, capped at 8 s, with ±25 % jitter.

## Development

```sh
cargo test
cargo clippy --all-targets
```

The tests load the shared vectors from `../contract/vectors.json` and run every
method against a local fake HTTP server. `examples/live_check.rs` runs against
staging with real credentials (`ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL`,
`ONCHAINSUITE_USER_SIGNING_SECRET`).
