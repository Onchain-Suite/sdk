# OnchainSuite Kotlin / JVM SDK

Server SDK for OnchainSuite in-app messaging, for Kotlin and Java backends: track events and manage web2 users, sign user tokens for the browser and app SDKs, and verify webhooks.

- **Runtime:** Java 11+. HTTP is the JDK's `java.net.http.HttpClient`, and signing is `javax.crypto`. The only dependency is `kotlinx-serialization-json`, because the JDK has no JSON parser.
- **Calls block** and are thread-safe. Create one client and share it. From coroutines, wrap calls in `withContext(Dispatchers.IO)`.
- **For Android apps,** use the in-app client in [`native/kotlin`](../../native/kotlin/README.md). This package holds your secret API key and belongs on your server.

## Install

Not published yet. Until then, include this folder in your Gradle build:

```kotlin
// settings.gradle.kts
includeBuild("../sdk/sdks/kotlin")

// build.gradle.kts
dependencies { implementation("com.onchainsuite:onchainsuite:0.1.0") }
```

## Quickstart

### Client

```kotlin
import com.onchainsuite.OnchainSuite

// With no key, ONCHAINSUITE_API_KEY is used; ONCHAINSUITE_BASE_URL overrides the base URL.
val client = OnchainSuite(
    System.getenv("ONCHAINSUITE_API_KEY"),
    OnchainSuite.Options(
        timeout = Duration.ofSeconds(10), // per attempt, default 30 s
        maxRetries = 2,                   // default 2
    ),
)
```

Other options: `baseUrl` (default `https://api.onchainsuite.com/api/v1`) and `httpClient`, your own `java.net.http.HttpClient`.

From Java: `new OnchainSuite("sk_live_...")`, or `new OnchainSuite(null, new OnchainSuite.Options("https://...", Duration.ofSeconds(10), 2, null))`.

### Track an event

```kotlin
val res = client.inApp.track(
    "user_123", "signed_up",
    traits = mapOf("plan" to "pro"),
    payload = mapOf("source" to "landing"),
    idempotencyKey = "signup-user_123",
)
// res.accepted, res.deduplicated
```

`occurredAt` (an `Instant`) defaults to now. It's stamped once, so a retried request is deduplicated.

### Users

```kotlin
client.inApp.setTraits("user_123", mapOf("plan" to "team", "trial" to null)) // null removes
client.inApp.setSubscription("user_123", false) // opt out of in-app messages
client.inApp.eraseUser("user_123")              // erase everything; cannot be undone
```

Traits and payloads must not hold personal data (email, phone, name or address). If they do, the API answers `PERSONAL_IDENTIFIER_REJECTED`.

Values can be strings, numbers, booleans, null, `Instant`s, and maps and lists of those.

### Push a message

```kotlin
client.inApp.push(
    PushMessage(
        userId = "user_123", // or walletAddress: exactly one
        title = "Welcome",
        body = "Thanks for joining.",
        ctaLabel = "Open",
        ctaUrl = "https://example.com/start",
    ),
)
```

To send a saved template instead, use `templateId` and `variables`. Java callers can chain: `PushMessage.toUser("user_123").withTitle("Welcome").withCta("Open", url)`.

### User token (for the browser and app SDKs)

```kotlin
val token = OnchainSuite.createUserToken(
    "user_123",
    System.getenv("ONCHAINSUITE_USER_SIGNING_SECRET"),
    expiresInSeconds = 3600, // 1 to 2,592,000 (30 days); default 1 hour
)
```

Return it to your web or mobile app for `identify(userId, userToken)`. The signing secret (`uis_live_…` / `uis_test_…`) must stay on your server.

### Verify a webhook

```kotlin
// Ktor
post("/webhooks/onchainsuite") {
    val raw = call.receive<ByteArray>() // the exact bytes; do not re-encode
    val event = try {
        OnchainSuite.verifyWebhook(raw, call.request.header(Webhooks.SIGNATURE_HEADER), secret)
    } catch (e: WebhookVerificationException) {
        return@post call.respond(HttpStatusCode.BadRequest)
    }
    // event["type"], event["data"] ...
    call.respond(HttpStatusCode.OK)
}
```

In Spring, take the body as `@RequestBody byte[]`. The default tolerance is 300 s; change it with `toleranceSeconds`. `now` overrides the clock in tests (`createUserToken` takes it too).

## Errors

Every failed API call throws `OnchainSuiteException`:

```kotlin
try {
    client.inApp.track("user_123", "signed_up")
} catch (e: OnchainSuiteException) {
    log.warn("{} {} {} {}", e.status, e.code, e.message, e.requestId)
}
```

| Field | Meaning |
|---|---|
| `status` | HTTP status, 0 when no response arrived |
| `code` | the API's code, or a fallback below |
| `message` | human-readable; never contains the API key |
| `details` | the API's `error.details`, as maps and lists |
| `requestId` | quote this to support |
| `retryAfter` | the `Retry-After` header, as a `Duration` |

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

Client-side validation throws `IllegalArgumentException` and sends nothing. It covers an empty or over-256-character user ID, a bad push target, the wrong secret, a bad lifetime and a missing key. Webhook failures throw `WebhookVerificationException`, a subclass of `OnchainSuiteException` with code `WEBHOOK_VERIFICATION_FAILED`.

## Retries

- A 429 is retried for every call.
- A 5xx, network error or timeout is retried only for `track`, which the server deduplicates.
- The wait is the `Retry-After` header (capped at 30 s). Without one, it's 0.5 s × 2^attempt (capped at 8 s) with ±25 % jitter.
- At most `maxRetries` retries.

## Tests

```sh
./gradlew test
```

The tests load the shared vectors from `../contract/vectors.json`, and they also run once over a real local HTTP server.

`./gradlew liveCheck` runs every call against a real environment. It needs `ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and `ONCHAINSUITE_USER_SIGNING_SECRET`.
