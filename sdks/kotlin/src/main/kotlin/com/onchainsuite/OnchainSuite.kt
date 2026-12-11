package com.onchainsuite

import kotlinx.serialization.json.JsonElement
import java.io.IOException
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.HttpTimeoutException
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ThreadLocalRandom

/**
 * The OnchainSuite server SDK for Kotlin and Java: in-app events and messages
 * for web2 users, user tokens for the browser and app SDKs, and webhook
 * verification. Thread-safe; create one and share it.
 *
 * Calls block the calling thread. From coroutines, call them inside
 * `withContext(Dispatchers.IO)`.
 *
 * ```kotlin
 * val client = OnchainSuite("sk_live_...")
 * client.inApp.track("user_123", "signed_up", traits = mapOf("plan" to "pro"))
 * ```
 */
public class OnchainSuite internal constructor(
    apiKey: String?,
    options: Options,
    private val transport: Transport,
    internal val clock: () -> Instant,
    private val sleeper: (Duration) -> Unit,
    private val jitter: () -> Double,
    env: (String) -> String?,
) {
    /**
     * Builds a client. With no [apiKey], `ONCHAINSUITE_API_KEY` is used; with no
     * [Options.baseUrl], `ONCHAINSUITE_BASE_URL`, then the production API.
     */
    @JvmOverloads
    public constructor(apiKey: String? = null, options: Options = Options()) : this(
        apiKey, options, JdkTransport(options.httpClient ?: defaultHttpClient()),
        Instant::now, { Thread.sleep(it.toMillis()) }, { ThreadLocalRandom.current().nextDouble() }, System::getenv,
    )

    /** Client settings. Unset values take the defaults in SPEC.md. */
    public class Options @JvmOverloads constructor(
        /** The API base URL, including `/api/v1`. */
        public val baseUrl: String? = null,
        /** Per-attempt timeout. Default 30 s. */
        public val timeout: Duration = Duration.ofSeconds(30),
        /** How many times a failed call may be retried. Default 2; 0 turns retrying off. */
        public val maxRetries: Int = 2,
        /** Your own `java.net.http.HttpClient` (proxies, executors). */
        public val httpClient: HttpClient? = null,
    )

    private val apiKey: String = apiKey?.trim()?.takeIf { it.isNotEmpty() }
        ?: env("ONCHAINSUITE_API_KEY")?.trim()?.takeIf { it.isNotEmpty() }
        ?: throw IllegalArgumentException("Pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY")
    private val baseUrl: String = (options.baseUrl?.trim()?.takeIf { it.isNotEmpty() }
        ?: env("ONCHAINSUITE_BASE_URL")?.trim()?.takeIf { it.isNotEmpty() }
        ?: DEFAULT_BASE_URL).trimEnd('/')
    private val timeout: Duration =
        if (options.timeout.isNegative || options.timeout.isZero) Duration.ofSeconds(30) else options.timeout
    private val maxRetries: Int = options.maxRetries.coerceAtLeast(0)

    /** In-app messages for web2 users: track, traits, subscription, erase, push. */
    public val inApp: InApp = InApp(this)

    internal class Request(
        val method: String,
        val path: String, // already percent-encoded
        val body: JsonElement? = null,
        val safeToRepeat: Boolean = false,
    )

    /** Sends with retries; returns the unwrapped `data` (null for an empty body). */
    internal fun send(r: Request): JsonElement? {
        val payload = r.body?.toString()
        val url = URI.create(baseUrl + r.path)
        var attempt = 0
        while (true) {
            try {
                return once(r.method, url, payload)
            } catch (e: OnchainSuiteException) {
                if (attempt >= maxRetries || !retryable(e, r.safeToRepeat)) throw e
                try {
                    sleeper(delay(e, attempt))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw e
                }
                attempt++
            }
        }
    }

    private fun retryable(e: OnchainSuiteException, safe: Boolean): Boolean = when {
        e.status == 429 -> true
        !safe -> false
        else -> e.status >= 500 || e.code == "NETWORK_ERROR" || e.code == "TIMEOUT"
    }

    private fun delay(e: OnchainSuiteException, attempt: Int): Duration {
        e.retryAfter?.let { return if (it > MAX_RETRY_AFTER) MAX_RETRY_AFTER else it }
        val baseMs = if (attempt >= 5) MAX_BACKOFF_MS else minOf(500L shl attempt, MAX_BACKOFF_MS)
        return Duration.ofMillis((baseMs * (0.75 + jitter() * 0.5)).toLong())
    }

    private fun once(method: String, url: URI, payload: String?): JsonElement? {
        val headers = buildMap {
            put("Authorization", "Bearer $apiKey")
            put("Accept", "application/json")
            put("User-Agent", USER_AGENT)
            if (payload != null) put("Content-Type", "application/json")
        }
        val res = try {
            transport.send(method, url, headers, payload, timeout)
        } catch (e: HttpTimeoutException) {
            throw OnchainSuiteException(0, "TIMEOUT", "request timed out after ${timeout.toMillis()} ms", cause = e)
        } catch (e: IOException) {
            // JDK transport messages name the host, never the headers, so the key cannot leak.
            throw OnchainSuiteException(0, "NETWORK_ERROR", "network error: ${e.message ?: e::class.simpleName}", cause = e)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw OnchainSuiteException(0, "NETWORK_ERROR", "interrupted", cause = e)
        }
        if (res.status !in 200..299) throw errorFromResponse(res.status, res.body, res.header, clock())
        return unwrapEnvelope(res.body)
    }

    public companion object {
        /** The SDK version, sent in the User-Agent header. */
        public const val VERSION: String = "0.1.0"

        /** The production API. */
        public const val DEFAULT_BASE_URL: String = "https://api.onchainsuite.com/api/v1"

        internal const val USER_AGENT = "onchainsuite-kotlin/$VERSION"
        private val MAX_RETRY_AFTER: Duration = Duration.ofSeconds(30)
        private const val MAX_BACKOFF_MS = 8_000L

        private fun defaultHttpClient(): HttpClient =
            HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()

        /**
         * Signs a user token on YOUR server, for the browser and app SDKs'
         * `identify(userId, userToken)`. HS256 with the environment's user
         * signing secret (`uis_live_…` / `uis_test_…`). Never ship the secret to
         * a client.
         *
         * @param expiresInSeconds whole seconds, from 1 to 2,592,000 (30 days). Default 1 hour.
         * @param now the signing time; tests pass a fixed one.
         */
        @JvmStatic
        @JvmOverloads
        public fun createUserToken(
            userId: String,
            signingSecret: String,
            expiresInSeconds: Long = 3600,
            now: Instant = Instant.now(),
        ): String = UserTokens.create(userId, signingSecret, expiresInSeconds, now)

        /**
         * Checks an OnchainSuite webhook and returns the parsed event.
         *
         * @param rawBody the request body exactly as received.
         * @param signatureHeader the `X-OnChain-Signature` header (`t=<unix>,v1=<hex>[,v1=…]`).
         * @param toleranceSeconds allowed clock skew, default 300. Negative turns the check off (not recommended).
         * @throws WebhookVerificationException when the delivery is not authentic, too old or not JSON.
         */
        @JvmStatic
        @JvmOverloads
        public fun verifyWebhook(
            rawBody: ByteArray,
            signatureHeader: String?,
            secret: String,
            toleranceSeconds: Long = Webhooks.DEFAULT_TOLERANCE_SECONDS,
            now: Instant = Instant.now(),
        ): Map<String, Any?> = Webhooks.verify(rawBody, signatureHeader, secret, toleranceSeconds, now)

        /** [verifyWebhook] for a body you already hold as a String (its UTF-8 bytes are verified). */
        @JvmStatic
        @JvmOverloads
        public fun verifyWebhook(
            rawBody: String,
            signatureHeader: String?,
            secret: String,
            toleranceSeconds: Long = Webhooks.DEFAULT_TOLERANCE_SECONDS,
            now: Instant = Instant.now(),
        ): Map<String, Any?> =
            Webhooks.verify(rawBody.toByteArray(Charsets.UTF_8), signatureHeader, secret, toleranceSeconds, now)
    }
}

/** `data` from `{ "success": …, "data": … }`, or the body as it is when it has no envelope. */
internal fun unwrapEnvelope(raw: String): JsonElement? {
    val parsed = parseJsonOrNull(raw) ?: return null
    if (parsed is kotlinx.serialization.json.JsonObject && "success" in parsed && "data" in parsed) return parsed["data"]
    return parsed
}

/** One HTTP exchange. Swappable in tests. */
internal fun interface Transport {
    fun send(method: String, url: URI, headers: Map<String, String>, body: String?, timeout: Duration): Response
}

internal class Response(val status: Int, val body: String, val header: (String) -> String?)

internal class JdkTransport(private val client: HttpClient) : Transport {
    override fun send(method: String, url: URI, headers: Map<String, String>, body: String?, timeout: Duration): Response {
        val builder = HttpRequest.newBuilder(url).timeout(timeout)
            .method(method, body?.let { HttpRequest.BodyPublishers.ofString(it) } ?: HttpRequest.BodyPublishers.noBody())
        headers.forEach { (k, v) -> builder.header(k, v) }
        val res = client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
        return Response(res.statusCode(), res.body() ?: "") { name -> res.headers().firstValue(name).orElse(null) }
    }
}
