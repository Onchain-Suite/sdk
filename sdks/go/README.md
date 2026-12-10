# OnchainSuite Go SDK

Server SDK for OnchainSuite in-app messaging: track events and manage web2
users, sign user tokens for the browser SDK, and verify webhooks. Standard
library only, Go 1.21+.

## Install

```sh
go get github.com/Onchain-Suite/sdk/sdks/go
```

```go
import onchainsuite "github.com/Onchain-Suite/sdk/sdks/go"
```

## Quickstart

### Client

```go
// An empty key falls back to ONCHAINSUITE_API_KEY; ONCHAINSUITE_BASE_URL
// overrides the base URL when set.
client, err := onchainsuite.New(os.Getenv("ONCHAINSUITE_API_KEY"),
	onchainsuite.WithTimeout(10*time.Second), // per attempt, default 30 s
	onchainsuite.WithMaxRetries(2),           // default 2
)
if err != nil {
	log.Fatal(err)
}
```

Other options: `WithBaseURL` (default `https://api.onchainsuite.com/api/v1`)
and `WithHTTPClient`.

### Track an event

```go
res, err := client.InApp.Track(ctx, "user_123", "signed_up", &onchainsuite.TrackOptions{
	Traits:         map[string]any{"plan": "pro"},
	Payload:        map[string]any{"source": "landing"},
	IdempotencyKey: "signup-user_123",
})
// res.Accepted, res.Deduplicated
```

`OccurredAt` defaults to now, stamped once so a retried request dedupes.

### Users

```go
client.InApp.SetTraits(ctx, "user_123", map[string]any{"plan": "team", "trial": nil}) // nil removes
client.InApp.SetSubscription(ctx, "user_123", false) // opt out of in-app messages
client.InApp.EraseUser(ctx, "user_123")              // erase everything; cannot be undone
```

Traits and payloads must not hold personal data (email, phone, name,
address); the API answers `PERSONAL_IDENTIFIER_REJECTED`.

### Push a message

```go
_, err := client.InApp.Push(ctx, onchainsuite.PushParams{
	UserID:   "user_123", // or WalletAddress, exactly one
	Title:    "Welcome",
	Body:     "Thanks for joining.",
	CTALabel: "Open",
	CTAURL:   "https://example.com/start",
})
```

Use `TemplateID` and `Variables` to send a saved template instead.

### User token (for the browser SDK)

```go
token, err := onchainsuite.CreateUserToken("user_123", os.Getenv("ONCHAINSUITE_USER_SIGNING_SECRET"),
	onchainsuite.WithExpiresIn(time.Hour)) // whole seconds, 1 s to 30 days; default 1 h
```

Pass it to the browser SDK's `identify({ userId, userToken })`. The signing
secret (`uis_live_…` / `uis_test_…`) must stay on your server.

### Verify a webhook

```go
func handler(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body) // the exact bytes; do not re-encode
	event, err := onchainsuite.VerifyWebhook(raw, r.Header.Get(onchainsuite.SignatureHeader), secret)
	if errors.Is(err, onchainsuite.ErrWebhookVerification) {
		http.Error(w, "bad signature", http.StatusBadRequest)
		return
	}
	// event["type"], event["data"] ...
}
```

The default tolerance is 300 s; change it with `WithTolerance`. `WithNow`
overrides the clock in tests (it works for `CreateUserToken` too).

## Errors

Every failed API call returns an `*onchainsuite.Error`:

```go
var apiErr *onchainsuite.Error
if errors.As(err, &apiErr) {
	log.Println(apiErr.Status, apiErr.Code, apiErr.Message, apiErr.RequestID)
}
```

| Field | Meaning |
|---|---|
| `Status` | HTTP status, 0 when no response arrived |
| `Code` | the API's code, or a fallback below |
| `Message` | human-readable; never contains the API key |
| `Details` | the API's `error.details` |
| `RequestID` | quote this to support |
| `RetryAfter`, `HasRetryAfter` | the `Retry-After` header |

Codes the SDK sets itself:

| Code | When |
|---|---|
| `UNAUTHORIZED` | 401 without an API code |
| `FORBIDDEN` | 403 without an API code |
| `NOT_FOUND` | 404 without an API code |
| `RATE_LIMITED` | 429 without an API code |
| `INTERNAL_ERROR` | 5xx without an API code |
| `HTTP_ERROR` | any other status without an API code |
| `NETWORK_ERROR` | no HTTP answer (status 0) |
| `TIMEOUT` | the attempt timed out (status 0) |

Common API codes include `PERSONAL_IDENTIFIER_REJECTED`.

Client-side validation (empty or over-256-character user ID, bad push target,
wrong secret, bad lifetime, missing key) wraps `onchainsuite.ErrInvalidArgument`
and sends nothing. Webhook failures wrap `onchainsuite.ErrWebhookVerification`.

## Retries

A 429 is retried for every call. A 5xx, network error or timeout is retried
only for `Track`, which the server dedupes. The SDK waits for `Retry-After`
(capped at 30 s), otherwise 0.5 s × 2^attempt (capped at 8 s) with ±25 %
jitter, up to `WithMaxRetries` times.

## Tests

```sh
go vet ./... && go test ./...
```

The tests load the shared vectors from `../contract/vectors.json`.
`examples/live_check` runs every call against a real environment; it needs
`ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and
`ONCHAINSUITE_USER_SIGNING_SECRET`.
