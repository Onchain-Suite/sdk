package com.onchainsuite

import com.sun.net.httpserver.HttpServer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import java.io.IOException
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpTimeoutException
import java.time.Duration
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val KEY = "sk_test_secretkey123"
private val NOW: Instant = Instant.parse("2026-12-11T10:00:00.123Z")

private class Sent(val method: String, val url: URI, val headers: Map<String, String>, val body: String?) {
    fun json(): JsonElement = Json.parseToJsonElement(body!!)
}

/** A scripted transport: answers in order (the last answer repeats), records every request. */
private class Fake(vararg answers: () -> Response) : Transport {
    private val queue = answers.toMutableList()
    val sent = CopyOnWriteArrayList<Sent>()
    override fun send(method: String, url: URI, headers: Map<String, String>, body: String?, timeout: Duration): Response {
        sent += Sent(method, url, headers, body)
        val next = if (queue.size > 1) queue.removeAt(0) else queue.first()
        return next()
    }
}

private fun ok(body: String) = { Response(200, body) { null } }
private fun status(code: Int, body: String = "", headers: Map<String, String> = emptyMap()) =
    { Response(code, body) { name -> headers.entries.firstOrNull { it.key.equals(name, true) }?.value } }

class ClientTest {
    private val sleeps = mutableListOf<Duration>()

    private fun client(
        fake: Transport,
        maxRetries: Int = 2,
        apiKey: String? = KEY,
        env: Map<String, String> = emptyMap(),
        baseUrl: String? = "https://api.test/api/v1/",
    ) = OnchainSuite(
        apiKey, OnchainSuite.Options(baseUrl = baseUrl, maxRetries = maxRetries), fake,
        { NOW }, { sleeps += it }, { 0.5 }, { env[it] },
    )

    // ---- requests ----

    @Test
    fun trackSendsEverythingAndStampsOccurredAt() {
        val fake = Fake(ok("""{"success":true,"data":{"accepted":true,"deduplicated":false,"idempotencyKey":"k1","test":true}}"""))
        val res = client(fake).inApp.track(
            "  user_1  ", "signed_up",
            traits = mapOf("plan" to "pro", "gone" to null),
            payload = mapOf("n" to 3, "tags" to listOf("a", "b")),
            idempotencyKey = "k1",
        )
        assertEquals(InApp.TrackResult(accepted = true, deduplicated = false, idempotencyKey = "k1", test = true), res)
        val s = fake.sent.single()
        assertEquals("POST", s.method)
        assertEquals("https://api.test/api/v1/inapp/events", s.url.toString())
        assertEquals("Bearer $KEY", s.headers["Authorization"])
        assertEquals("application/json", s.headers["Content-Type"])
        assertEquals("application/json", s.headers["Accept"])
        assertEquals("onchainsuite-kotlin/0.1.0", s.headers["User-Agent"])
        assertEquals(
            Json.parseToJsonElement(
                """{"userId":"user_1","event":"signed_up","traits":{"plan":"pro","gone":null},
                   "payload":{"n":3,"tags":["a","b"]},"idempotencyKey":"k1","occurredAt":"2026-12-11T10:00:00.123Z"}""",
            ),
            s.json(),
        )
    }

    @Test
    fun trackLeavesOutOptionalFieldsAndFormatsAGivenTime() {
        val fake = Fake(ok("""{"accepted":true}"""))
        client(fake).inApp.track("u", "e", occurredAt = Instant.parse("2026-01-02T03:04:05Z"))
        assertEquals(
            Json.parseToJsonElement("""{"userId":"u","event":"e","occurredAt":"2026-01-02T03:04:05.000Z"}"""),
            fake.sent.single().json(),
        )
    }

    @Test
    fun setTraitsEncodesTheUserIdAsOnePathSegment() {
        val fake = Fake(ok("""{"success":true,"data":{"traits":{"tier":"gold"}}}"""))
        val out = client(fake).inApp.setTraits("a/b c?ü", mapOf("tier" to "gold", "old" to null))
        val s = fake.sent.single()
        assertEquals("PATCH", s.method)
        assertEquals("https://api.test/api/v1/inapp/users/a%2Fb%20c%3F%C3%BC/traits", s.url.toString())
        assertEquals(Json.parseToJsonElement("""{"traits":{"tier":"gold","old":null}}"""), s.json())
        assertEquals(mapOf("traits" to mapOf("tier" to "gold")), out)
    }

    @Test
    fun setSubscriptionAndEraseUser() {
        val fake = Fake(ok("""{"success":true,"data":{"ok":true,"subscribed":false}}"""), ok("""{"success":true,"data":{"erased":true}}"""))
        val c = client(fake)
        assertEquals(InApp.SubscriptionResult(ok = true, subscribed = false), c.inApp.setSubscription("u-1", false))
        assertEquals(mapOf("erased" to true), c.inApp.eraseUser("u-1"))
        val (put, delete) = fake.sent
        assertEquals("PUT", put.method)
        assertEquals("/api/v1/inapp/users/u-1/subscription", put.url.path)
        assertEquals(Json.parseToJsonElement("""{"subscribed":false}"""), put.json())
        assertEquals("DELETE", delete.method)
        assertEquals("/api/v1/inapp/users/u-1", delete.url.path)
        assertNull(delete.body)
        assertNull(delete.headers["Content-Type"])
    }

    @Test
    fun pushSendsOnlyTheFieldsGiven() {
        val fake = Fake(ok("""{"success":true,"data":{"deliveryId":"d1"}}"""))
        val c = client(fake)
        val out = c.inApp.push(
            PushMessage.toWallet(" 0xabc ").withTitle("Hi").withTemplate("t1", mapOf("name" to "Ada")).withCta("Open", "https://x.test"),
        )
        assertEquals(mapOf("deliveryId" to "d1"), out)
        assertEquals(
            Json.parseToJsonElement(
                """{"walletAddress":"0xabc","title":"Hi","templateId":"t1","variables":{"name":"Ada"},"ctaLabel":"Open","ctaUrl":"https://x.test"}""",
            ),
            fake.sent.single().json(),
        )
    }

    // ---- validation: nothing is sent ----

    @Test
    fun validationFailsBeforeAnyRequest() {
        val fake = Fake(ok("{}"))
        val c = client(fake)
        assertFailsWith<IllegalArgumentException> { c.inApp.track("   ", "e") }
        assertFailsWith<IllegalArgumentException> { c.inApp.setTraits("x".repeat(257), emptyMap()) }
        assertFailsWith<IllegalArgumentException> { c.inApp.eraseUser("﻿ \n") }
        assertFailsWith<IllegalArgumentException> { c.inApp.push(PushMessage(title = "no address")) }
        assertFailsWith<IllegalArgumentException> { c.inApp.push(PushMessage(userId = "u", walletAddress = "0x1")) }
        assertFailsWith<IllegalArgumentException> { c.inApp.push(PushMessage(userId = "  ", walletAddress = "")) }
        assertFailsWith<IllegalArgumentException> { c.inApp.track("u", "e", traits = mapOf("bad" to Any())) }
        assertTrue(fake.sent.isEmpty())
        // 256 UTF-16 units is the limit, so 128 emoji (2 units each) fit and one more does not.
        c.inApp.eraseUser("😀".repeat(128))
        assertFailsWith<IllegalArgumentException> { c.inApp.eraseUser("😀".repeat(128) + "x") }
    }

    @Test
    fun keyAndBaseUrlFallBackToTheEnvironment() {
        val fake = Fake(ok("{}"))
        client(fake, apiKey = null, baseUrl = null, env = mapOf("ONCHAINSUITE_API_KEY" to "sk_test_env", "ONCHAINSUITE_BASE_URL" to "https://env.test/api/v1"))
            .inApp.eraseUser("u")
        assertEquals("Bearer sk_test_env", fake.sent.single().headers["Authorization"])
        assertEquals("https://env.test/api/v1/inapp/users/u", fake.sent.single().url.toString())
        assertFailsWith<IllegalArgumentException> { client(fake, apiKey = " ", env = emptyMap()) }
        val prod = Fake(ok("{}"))
        client(prod, baseUrl = null).inApp.eraseUser("u")
        assertEquals("https://api.onchainsuite.com/api/v1/inapp/users/u", prod.sent.single().url.toString())
    }

    // ---- errors ----

    private fun failWith(answer: () -> Response): OnchainSuiteException =
        assertFailsWith { client(Fake(answer), maxRetries = 0).inApp.setTraits("u", emptyMap()) }

    @Test
    fun errorEnvelopeIsMapped() {
        val e = failWith(
            status(
                422,
                """{"success":false,"error":{"code":"PERSONAL_IDENTIFIER_REJECTED","message":"no email",
                   "details":{"code":"X","message":"inner","details":{"field":"email"}}},"meta":{"requestId":"req_1"}}""",
                mapOf("x-request-id" to "req_header"),
            ),
        )
        assertEquals(422, e.status)
        assertEquals("PERSONAL_IDENTIFIER_REJECTED", e.code)
        assertEquals("no email", e.message)
        assertEquals(mapOf("field" to "email"), e.details)
        assertEquals("req_1", e.requestId)
        assertNull(e.retryAfter)
    }

    @Test
    fun fallbackCodesAndMessages() {
        for ((s, code) in listOf(401 to "UNAUTHORIZED", 403 to "FORBIDDEN", 404 to "NOT_FOUND", 429 to "RATE_LIMITED", 500 to "INTERNAL_ERROR", 503 to "INTERNAL_ERROR", 400 to "HTTP_ERROR")) {
            val e = failWith(status(s, "not json"))
            assertEquals(code, e.code)
            assertEquals("Request failed with status $s", e.message)
        }
        assertEquals("a; b; 3", failWith(status(400, """{"message":["a","b",3]}""")).message)
        assertEquals("top", failWith(status(400, """{"error":{"message":null},"message":"top"}""")).message)
        assertEquals("HTTP_ERROR", failWith(status(400, """{"error":{"code":""}}""")).code)
        val plainDetails = failWith(status(400, """{"error":{"details":{"field":"x"}}}"""))
        assertEquals(mapOf("field" to "x"), plainDetails.details)
    }

    @Test
    fun requestIdSources() {
        assertEquals("body", failWith(status(400, """{"requestId":"body"}""", mapOf("x-request-id" to "h"))).requestId)
        assertEquals("h", failWith(status(400, "{}", mapOf("x-request-id" to "h"))).requestId)
        // "unknown" from the first source leaves it unset; no fall-through.
        assertNull(failWith(status(400, """{"meta":{"requestId":"unknown"}}""", mapOf("x-request-id" to "h"))).requestId)
    }

    @Test
    fun retryAfterSecondsAndDate() {
        assertEquals(Duration.ofSeconds(7), failWith(status(429, "", mapOf("Retry-After" to "7"))).retryAfter)
        // 10.123 s after NOW (which has .123 ms) rounds up to 10 s; the header has whole seconds.
        assertEquals(Duration.ofSeconds(10), failWith(status(429, "", mapOf("Retry-After" to "Fri, 11 Dec 2026 10:00:10 GMT"))).retryAfter)
        assertEquals(Duration.ZERO, failWith(status(429, "", mapOf("Retry-After" to "Fri, 11 Dec 2026 09:00:00 GMT"))).retryAfter)
        assertNull(failWith(status(429, "", mapOf("Retry-After" to "soon"))).retryAfter)
    }

    @Test
    fun theKeyNeverAppearsInAnError() {
        val e = assertFailsWith<OnchainSuiteException> {
            client({ _, _, _, _, _ -> throw IOException("connection refused") }, maxRetries = 0).inApp.eraseUser("u")
        }
        assertEquals("NETWORK_ERROR", e.code)
        assertFalse(KEY in e.toString())
        val t = assertFailsWith<OnchainSuiteException> {
            client({ _, _, _, _, _ -> throw HttpTimeoutException("timed out") }, maxRetries = 0).inApp.eraseUser("u")
        }
        assertEquals("TIMEOUT", t.code)
    }

    // ---- retries ----

    @Test
    fun a429IsRetriedForEveryCallHonouringRetryAfter() {
        val fake = Fake(status(429, "", mapOf("Retry-After" to "3")), status(429, "", mapOf("Retry-After" to "120")), ok("""{"ok":true}"""))
        client(fake).inApp.setTraits("u", emptyMap())
        assertEquals(3, fake.sent.size)
        assertEquals(listOf(Duration.ofSeconds(3), Duration.ofSeconds(30)), sleeps) // capped at 30 s
    }

    @Test
    fun serverErrorsAreRetriedOnlyForTrackWithTheSameOccurredAt() {
        var calls = 0
        val clock = Instant.parse("2026-12-11T10:00:00.123Z")
        val fake = Fake(status(503), { Response(0, "") { null }.also { calls++ }.let { throw IOException("reset") } }, ok("""{"accepted":true}"""))
        val c = OnchainSuite(KEY, OnchainSuite.Options(baseUrl = "https://api.test/api/v1"), fake, { clock.plusSeconds((calls++).toLong()) }, { sleeps += it }, { 0.5 }, { null })
        assertTrue(c.inApp.track("u", "e").accepted)
        assertEquals(3, fake.sent.size)
        assertEquals(1, fake.sent.map { it.json() }.toSet().size) // one occurredAt, resent each time
        assertEquals(listOf(Duration.ofMillis(500), Duration.ofMillis(1000)), sleeps) // 0.5 s × 2^n, jitter centred

        val other = Fake(status(503), ok("{}"))
        assertFailsWith<OnchainSuiteException> { client(other).inApp.setTraits("u", emptyMap()) }
        assertEquals(1, other.sent.size)
    }

    @Test
    fun retriesStopAtMaxRetries() {
        val fake = Fake(status(429))
        val e = assertFailsWith<OnchainSuiteException> { client(fake, maxRetries = 2).inApp.eraseUser("u") }
        assertEquals("RATE_LIMITED", e.code)
        assertEquals(3, fake.sent.size)
    }

    // ---- the real JDK transport, over a local HTTP server ----

    @Test
    fun realHttpRoundTrip() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val seen = CopyOnWriteArrayList<String>()
        server.createContext("/") { ex ->
            val body = ex.requestBody.readBytes().decodeToString()
            seen += "${ex.requestMethod} ${ex.requestURI.rawPath} ${ex.requestHeaders.getFirst("Authorization")} ${ex.requestHeaders.getFirst("User-Agent")} $body"
            val (code, out) = if (ex.requestURI.rawPath.endsWith("/traits")) {
                ex.responseHeaders.add("X-Request-Id", "req_9")
                422 to """{"error":{"code":"PERSONAL_IDENTIFIER_REJECTED","message":"no"}}"""
            } else 200 to """{"success":true,"data":{"accepted":true,"deduplicated":true,"test":false}}"""
            val bytes = out.toByteArray()
            ex.sendResponseHeaders(code, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val c = OnchainSuite(KEY, OnchainSuite.Options(baseUrl = "http://127.0.0.1:${server.address.port}/api/v1"))
            assertTrue(c.inApp.track("u", "e", idempotencyKey = "k").deduplicated)
            val e = assertFailsWith<OnchainSuiteException> { c.inApp.setTraits("u", mapOf("email" to "a@b.c")) }
            assertEquals("PERSONAL_IDENTIFIER_REJECTED", e.code)
            assertEquals("req_9", e.requestId)
            assertTrue(seen[0].startsWith("POST /api/v1/inapp/events Bearer $KEY onchainsuite-kotlin/0.1.0 {\"userId\":\"u\""))
            assertTrue(seen[1].startsWith("PATCH /api/v1/inapp/users/u/traits"))
        } finally {
            server.stop(0)
        }
    }
}
