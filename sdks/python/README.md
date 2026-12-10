# onchainsuite (Python)

The OnchainSuite server SDK for Python: in-app events for web2 users, browser
user tokens, and webhook verification. Python 3.10+, standard library only.

## Install

```bash
pip install onchainsuite
```

## Quickstart

```python
from onchainsuite import OnchainSuite

client = OnchainSuite()  # reads ONCHAINSUITE_API_KEY (sk_live_... / sk_test_...)
# or: OnchainSuite(api_key="sk_test_...", base_url=None, timeout=30, max_retries=2)
```

`ONCHAINSUITE_BASE_URL` overrides the default base URL
(`https://api.onchainsuite.com/api/v1`). An `sk_test_` key validates every call
and writes nothing.

### Track an event

```python
client.inapp.track(
    "user_123",
    "signed_up",
    traits={"plan": "pro"},          # non-personal traits only
    payload={"source": "web"},
    idempotency_key="signup-user_123",
)
```

`occurred_at` defaults to now (ISO 8601 UTC with milliseconds). It is stamped
once, so a retried request carries the same time and is deduplicated.

### Traits, subscription, erasure

```python
client.inapp.set_traits("user_123", {"plan": "team", "country": None})  # None removes a trait
client.inapp.set_subscription("user_123", False)  # opt out of in-app messages
client.inapp.erase_user("user_123")               # erase everything; cannot be undone
```

### Push

```python
client.inapp.push(user_id="user_123", title="Welcome", body="Thanks for joining")
client.inapp.push(wallet_address="0xabc...", template_id="tpl_123", variables={"name": "Ada"})
```

Give exactly one of `user_id` or `wallet_address`. Only the fields you pass are sent.

### User token (for the browser SDK)

```python
from onchainsuite import create_user_token

token = create_user_token("user_123", os.environ["ONCHAINSUITE_USER_SIGNING_SECRET"], expires_in=3600)
# browser: identify({ userId: "user_123", userToken: token })
```

An HS256 JWT signed with the user signing secret (`uis_live_...` / `uis_test_...`).
`expires_in` is 1 to 2592000 seconds. Never send the secret to a browser.

### Verify a webhook

```python
from onchainsuite import verify_webhook, WebhookVerificationError

# Flask
@app.post("/webhooks/onchainsuite")
def hook():
    try:
        event = verify_webhook(
            request.get_data(),                         # the RAW body bytes
            request.headers.get("X-OnChain-Signature"),  # or the headers mapping
            os.environ["ONCHAINSUITE_WEBHOOK_SECRET"],
        )
    except WebhookVerificationError:
        return "", 400
    handle(event["type"], event["data"])
    return "", 204
```

Pass the body exactly as received: re-serialising parsed JSON does not
reproduce the signed bytes. Deliveries older than `tolerance` seconds (default
300) are rejected.

## Errors

Every failed call raises `OnchainSuiteError` with `status`, `code`, `message`,
`details`, `request_id` and `retry_after` (seconds). Branch on `code`.

| Code | When |
|---|---|
| API codes (`PERSONAL_IDENTIFIER_REJECTED`, `VALIDATION_ERROR`, ...) | from the response's `error.code` |
| `UNAUTHORIZED` | 401 without a code |
| `FORBIDDEN` | 403 without a code |
| `NOT_FOUND` | 404 without a code |
| `RATE_LIMITED` | 429 without a code |
| `INTERNAL_ERROR` | 5xx without a code |
| `HTTP_ERROR` | any other status without a code |
| `NETWORK_ERROR` | no HTTP answer (`status` 0) |
| `TIMEOUT` | the attempt timed out (`status` 0) |

Invalid arguments (empty or over-256-character `user_id`, bad push target,
wrong secret type, bad `expires_in`) raise `ValueError` before any request.
Webhook failures raise `WebhookVerificationError`.

## Retries

Up to `max_retries` (default 2). A 429 is always retried. A 5xx, network error
or timeout is retried only for `inapp.track`, which the API deduplicates.
`Retry-After` is honoured (capped at 30 s); otherwise the wait is
0.5 s x 2^attempt, capped at 8 s, with +/-25 % jitter.

## TLS certificates on macOS

The SDK uses Python's own TLS settings. Python installed from python.org on macOS ships without root certificates, so every call fails with `NETWORK_ERROR` and `CERTIFICATE_VERIFY_FAILED`. Fix it once by running `Install Certificates.command` from the Python folder in Applications, or point Python at the system bundle:

```bash
export SSL_CERT_FILE=/etc/ssl/cert.pem
```

## Development

```bash
python -m venv .venv && .venv/bin/pip install pytest
.venv/bin/python -m pytest            # or: python -m unittest discover -s tests
```

The tests load `../contract/vectors.json`, the shared contract every
OnchainSuite server SDK must pass. `examples/live_check.py` runs the full flow
against a live environment using `ONCHAINSUITE_API_KEY`,
`ONCHAINSUITE_BASE_URL` and `ONCHAINSUITE_USER_SIGNING_SECRET`.
