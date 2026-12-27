package com.onchainsuite.inapp

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * A scripted in-app gateway on MockWebServer: the HTTP endpoints plus a real
 * WebSocket that speaks the server side of Socket.IO.
 */
class FakeGateway {
    val server = MockWebServer()
    val http = CopyOnWriteArrayList<RecordedRequest>()
    val upgrades = CopyOnWriteArrayList<RecordedRequest>()
    /** Every Socket.IO frame the client sent, across connections. */
    val frames = CopyOnWriteArrayList<String>()
    @Volatile var socket: WebSocket? = null
    private val allSockets = CopyOnWriteArrayList<WebSocket>()
    /** Close the session right after accepting it, as for an app ID that is not allowed. */
    @Volatile var rejectAfterConnect = false
    @Volatile var identifyStatus = 201
    /** Answer sign-ins like a server that can renew: tokens t1, t2, … with r1, r2, … */
    @Volatile var renewable = false
    @Volatile var renewStatus = 201
    private val grants = AtomicInteger()

    private fun grant(): String {
        if (!renewable) return """{"success":true,"data":{"token":"sess","wsUrl":"/api/v1/inapp/register"}}"""
        val n = grants.incrementAndGet()
        return """{"success":true,"data":{"token":"t$n","wsUrl":"/api/v1/inapp/register","expiresIn":3600,"renewalToken":"r$n"}}"""
    }

    fun calls(path: String) = http.filter { it.requestUrl!!.encodedPath == "/api/v1/inapp$path" }

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl!!.encodedPath
                if (path.startsWith("/api/v1/inapp/register")) {
                    upgrades += request
                    return MockResponse().withWebSocketUpgrade(listener)
                }
                http += request
                return when (path) {
                    "/api/v1/inapp/identify", "/api/v1/inapp/verify" ->
                        if (identifyStatus == 201) json(201, grant())
                        else json(identifyStatus, """{"success":false,"error":{"code":"UNAUTHORIZED","message":"Invalid user token"}}""")
                    "/api/v1/inapp/session/renew" ->
                        if (renewStatus == 201) json(201, grant())
                        else json(renewStatus, """{"success":false,"error":{"code":"X","message":"no"}}""")
                    "/api/v1/inapp/session/end" -> json(201, """{"success":true,"data":{"ended":true}}""")
                    "/api/v1/inapp/challenge" -> json(201, """{"success":true,"data":{"message":"Sign this\nDomain: com.example.app"}}""")
                    "/api/v1/inapp/push/device", "/api/v1/inapp/push" -> json(200, """{"success":true,"data":{"ok":true}}""")
                    else -> json(404, "{}")
                }
            }
        }
        server.start()
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            socket = webSocket
            allSockets += webSocket
            webSocket.send("""0{"sid":"e1","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}""")
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
            frames += text
            when {
                text.startsWith("40") -> {
                    webSocket.send("""40{"sid":"s1"}""")
                    if (rejectAfterConnect) webSocket.send("41")
                }
                text.startsWith("42") && text.contains("\"REGISTER\"") -> {
                    val id = text.drop(2).takeWhile { it.isDigit() }
                    webSocket.send("""43$id[{"ok":true,"pendingCount":0}]""")
                }
            }
        }
    }

    val baseUrl: String get() = server.url("/").toString()

    fun push(message: String) = socket!!.send("""42["PUSH",$message]""")

    /** Client EVENT frames as "deliveryId:type". */
    fun events(): List<String> = frames.filter { it.startsWith("42[\"EVENT\"") }.map {
        val payload = (Json.parseToJsonElement(it.drop(2)) as JsonArray)[1].jsonObject
        "${payload.str("deliveryId")}:${payload.str("type")}"
    }

    fun body(request: RecordedRequest): JsonObject = Json.parseToJsonElement(request.body.readUtf8()).jsonObject

    fun shutdown() {
        allSockets.forEach { runCatching { it.close(1001, "shutdown") } }
        runCatching { server.shutdown() }
    }

    private fun json(code: Int, body: String) =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)
}

private fun JsonObject.str(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull

@OptIn(ExperimentalCoroutinesApi::class)
class OnchainSuiteInAppTest {
    private lateinit var gw: FakeGateway
    private var clock: Instant = Instant.parse("2027-01-04T09:00:00Z")
    private val http = OkHttpClient()

    @BeforeTest fun setUp() { gw = FakeGateway() }
    @AfterTest fun tearDown() { gw.shutdown() }

    private fun client(
        signMessage: (suspend (String, String) -> String)? = null,
        maxMessages: Int = 50,
    ) = OnchainSuiteInApp(
        OnchainSuiteInApp.Configuration(
            publishableKey = "pk_live_abc",
            apiBaseUrl = gw.baseUrl,
            appId = "com.example.app",
            signMessage = signMessage,
            maxMessages = maxMessages,
            httpClient = http,
            connectTimeoutMs = 3_000,
        ),
        { request -> OkHttpTransport(http, request) },
        { clock },
        Dispatchers.Default.limitedParallelism(1),
    )

    private suspend fun eventually(what: String, check: () -> Boolean) {
        repeat(300) { if (check()) return; delay(10) }
        if (!check()) fail("timed out waiting for: $what")
    }

    private fun message(id: String, expiresIn: Long? = 3600, cta: Boolean = true): String {
        val fields = mutableListOf(""""deliveryId":"$id"""", """"campaignRunId":"run_1"""", """"title":"Hi"""", """"body":"There"""")
        if (cta) fields += """"cta":{"label":"Open","url":"https://example.com/x"}"""
        if (expiresIn != null) fields += """"expiresAt":"${clock.plusSeconds(expiresIn)}""""
        return fields.joinToString(",", "{", "}")
    }

    private suspend fun signedIn(): OnchainSuiteInApp = client().also { it.identify("user_1", "jwt") }

    @Test fun identifySendsKeyAndOriginAndConnects() = runBlocking {
        val c = signedIn()
        assertEquals(ConnectionStatus.CONNECTED, c.status.value)
        assertEquals(Identity.User("user_1"), c.identity.value)

        val call = gw.http.first()
        assertEquals("/api/v1/inapp/identify", call.requestUrl!!.encodedPath)
        assertEquals("pk_live_abc", call.getHeader("x-publishable-key"))
        assertEquals("app://com.example.app", call.getHeader("Origin"))
        val body = gw.body(call)
        assertEquals("user_1", body.str("userId"))
        assertEquals("jwt", body.str("userToken"))
        assertEquals("true", body.str("renewable"))

        val upgrade = gw.upgrades.single()
        assertEquals("app://com.example.app", upgrade.getHeader("Origin"))
        assertEquals("/api/v1/inapp/register/", upgrade.requestUrl!!.encodedPath)
        assertEquals("4", upgrade.requestUrl!!.queryParameter("EIO"))
        assertEquals("""40{"token":"sess"}""", gw.frames.first())
        val register = gw.frames.first { it.contains("\"REGISTER\"") }
        assertTrue(register.endsWith("""["REGISTER",{}]"""), "a web2 user sends no wallet: $register")
        c.close()
    }

    @Test fun renewsADueTokenForThePushCallAndTheOpenConnection() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        clock = clock.plusSeconds(3_000)
        coroutineScope { repeat(3) { launch { c.registerDevice("device-$it") } } }
        assertEquals(1, gw.calls("/session/renew").size, "each renewal token works once")
        assertEquals("r1", gw.body(gw.calls("/session/renew").single()).str("renewalToken"))
        assertEquals("pk_live_abc", gw.calls("/session/renew").single().getHeader("x-publishable-key"))
        assertEquals(setOf("Bearer t2"), gw.calls("/push/device").map { it.getHeader("Authorization") }.toSet())
        eventually("RENEW on the open socket") { gw.frames.any { it == """42["RENEW",{"token":"t2"}]""" } }
        assertEquals(1, gw.upgrades.size)
        assertEquals(ConnectionStatus.CONNECTED, c.status.value)
        c.close()
    }

    @Test fun comesBackAfterSleepingPastTheTokensEnd() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        clock = clock.plusSeconds(18_000)
        gw.socket!!.send("41")
        eventually("reconnect with the new token") { gw.frames.any { it == """40{"token":"t2"}""" } }
        eventually("connected again") { c.status.value == ConnectionStatus.CONNECTED }
        assertEquals(1, gw.calls("/session/renew").size)
        c.close()
    }

    @Test fun signsOutWhenTheSessionCannotBeRenewed() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        val ended = AtomicInteger()
        c.onSessionEnded = { ended.incrementAndGet() }
        gw.renewStatus = 401
        clock = clock.plusSeconds(18_000)
        gw.socket!!.send("41")
        eventually("session ended") { ended.get() == 1 }
        assertNull(c.identity.value)
        assertEquals(ConnectionStatus.IDLE, c.status.value)
        assertEquals("SESSION_ENDED", (c.lastError.value as? OnchainSuiteException)?.code)
        assertEquals("INVALID_ARGUMENT", assertFailsWith<OnchainSuiteException> { c.registerDevice("d") }.code)
        c.close()
    }

    @Test fun doesNotFightAServerThatRefusesANewSession() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        gw.socket!!.send("41")
        eventually("server disconnect") { c.lastError.value != null }
        assertTrue(gw.calls("/session/renew").isEmpty())
        c.close()
    }

    @Test fun checksInWhenTheServerEndsTheSessionElsewhere() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        gw.renewStatus = 401
        clock = clock.plusSeconds(600)
        gw.socket!!.send("41")
        eventually("signed out") { c.identity.value == null }
        assertEquals(ConnectionStatus.IDLE, c.status.value)
        c.close()
    }

    @Test fun aBusyServerDoesNotSignTheUserOut() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        val ended = AtomicInteger()
        c.onSessionEnded = { ended.incrementAndGet() }
        gw.renewStatus = 503
        clock = clock.plusSeconds(3_000)
        c.registerDevice("d")
        assertEquals("Bearer t1", gw.calls("/push/device").single().getHeader("Authorization"))
        assertEquals(0, ended.get())
        assertEquals(Identity.User("user_1"), c.identity.value)
        c.close()
    }

    @Test fun logoutEndsTheSessionOnTheServer() = runBlocking {
        gw.renewable = true
        val c = signedIn()
        c.reset()
        eventually("session end call") { gw.calls("/session/end").size == 1 }
        assertEquals("r1", gw.body(gw.calls("/session/end").single()).str("renewalToken"))
        c.close()
    }

    @Test fun aServerThatCannotRenewWorksAsBefore() = runBlocking {
        val c = signedIn()
        clock = clock.plusSeconds(86_400)
        c.registerDevice("d")
        c.reset()
        delay(100)
        assertTrue(gw.calls("/session/renew").isEmpty())
        assertTrue(gw.calls("/session/end").isEmpty())
        c.close()
    }

    @Test fun identifyRequiresAToken() = runBlocking {
        val e = assertFailsWith<OnchainSuiteException> { client().identify("u", " ") }
        assertEquals("INVALID_ARGUMENT", e.code)
        assertTrue(gw.http.isEmpty())
    }

    @Test fun apiErrorFailsSignIn() = runBlocking {
        gw.identifyStatus = 401
        val c = client()
        val e = assertFailsWith<OnchainSuiteException> { c.identify("u", "bad") }
        assertEquals(401, e.status)
        assertEquals("UNAUTHORIZED", e.code)
        assertEquals("Invalid user token", e.message)
        assertEquals(ConnectionStatus.ERROR, c.status.value)
        assertNull(c.identity.value)
        c.close()
    }

    @Test fun rejectedAppIdFailsSignIn() = runBlocking {
        gw.rejectAfterConnect = true
        val c = client()
        val e = assertFailsWith<OnchainSuiteException> { c.identify("u", "jwt") }
        assertEquals("SERVER_DISCONNECT", e.code)
        assertContains(e.message!!, "app://com.example.app")
        assertEquals(ConnectionStatus.ERROR, c.status.value)
        c.close()
    }

    @Test fun walletSignIn() = runBlocking {
        var signed: Pair<String, String>? = null
        val c = client(signMessage = { message, wallet -> signed = message to wallet; "0xsig" })
        c.start("0xAbC")
        assertEquals("Sign this\nDomain: com.example.app" to "0xAbC", signed)
        val verify = gw.http.first { it.requestUrl!!.encodedPath == "/api/v1/inapp/verify" }
        assertEquals("0xsig", gw.body(verify).str("signature"))
        assertEquals(Identity.Wallet("0xAbC"), c.identity.value)
        assertTrue(gw.frames.any { it.endsWith("""["REGISTER",{"walletAddress":"0xAbC"}]""") })
        c.close()
    }

    @Test fun walletNeedsASigner() = runBlocking {
        val e = assertFailsWith<OnchainSuiteException> { client().start("0xabc") }
        assertEquals("INVALID_ARGUMENT", e.code)
    }

    @Test fun receivesMessagesAndReportsDeliveredOnce() = runBlocking {
        val c = signedIn()
        val callbacks = CopyOnWriteArrayList<String>()
        c.onMessage = { callbacks += it.deliveryId }
        gw.push(message("d1"))
        gw.push(message("d1")) // replay
        eventually("delivered event") { gw.events().isNotEmpty() }
        delay(100)
        assertEquals(listOf("d1"), c.messages.value.map { it.deliveryId })
        assertEquals("https://example.com/x", c.messages.value.single().cta?.url)
        assertEquals(clock.plusSeconds(3600), c.messages.value.single().expiresAt)
        assertEquals(listOf("d1"), callbacks)
        assertEquals(listOf("d1:delivered"), gw.events())
        assertTrue(gw.frames.none { it.startsWith("42[\"EVENT\"") && it.contains("walletAddress") })
        c.close()
    }

    @Test fun linkCheckKeepsDeepLinksAndRefusesScriptSchemes() {
        for (ok in listOf("https://x.io/a", "http://localhost:3000", "/rewards", "rewards?u=javascript:1", "myapp://offer/1", "mailto:a@b.co", "wc:abc")) {
            assertTrue(isSafeLinkUrl(ok), ok)
        }
        for (bad in listOf("javascript:x", " JaVaScRiPt:x", "java\tscript:x", "java\nscript:x", "\u0001javascript:x", "javascript\u200b:x", "data:text/html,x", "VBScript:x", "file:///x", "blob:https://x.io/1")) {
            assertTrue(!isSafeLinkUrl(bad), bad)
        }
    }

    @Test fun unsafeLinkDropsTheButtonAndKeepsTheMessage() = runBlocking {
        val c = signedIn()
        gw.push(message("d1").replace("https://example.com/x", "JavaScript:void(0)"))
        gw.push(message("d2").replace("https://example.com/x", "myapp://offer/1"))
        eventually("two messages") { c.messages.value.size == 2 }
        assertNull(c.messages.value.first().cta)
        assertNull(c.click("d1"))
        assertEquals("myapp://offer/1", c.click("d2"))
        c.close()
    }

    @Test fun viewedOnceDismissAndClick() = runBlocking {
        val c = signedIn()
        gw.push(message("d1"))
        gw.push(message("d2", cta = false))
        eventually("two messages") { c.messages.value.size == 2 }

        c.markViewed("d1")
        c.markViewed("d1")
        assertEquals("https://example.com/x", c.click("d1"))
        assertNull(c.click("d2"))
        c.dismiss("d2")
        assertEquals(listOf("d1"), c.messages.value.map { it.deliveryId })

        val expected = listOf("d1:delivered", "d2:delivered", "d1:viewed", "d1:clicked", "d2:clicked", "d2:dismissed")
        eventually("all events") { gw.events().size >= expected.size }
        assertEquals(expected, gw.events())

        gw.push(message("d2")) // replay of a dismissed message stays gone
        delay(150)
        assertEquals(listOf("d1"), c.messages.value.map { it.deliveryId })
        c.close()
    }

    @Test fun expiredMessagesAreDroppedAndPruned() = runBlocking {
        val c = signedIn()
        gw.push(message("old", expiresIn = -1))
        gw.push(message("soon", expiresIn = 60))
        gw.push(message("never", expiresIn = null))
        eventually("two live messages") { c.messages.value.size == 2 }
        assertEquals(listOf("soon", "never"), c.messages.value.map { it.deliveryId })
        clock = clock.plusSeconds(120)
        c.pruneExpired()
        assertEquals(listOf("never"), c.messages.value.map { it.deliveryId })
        c.close()
    }

    @Test fun maxMessagesKeepsNewest() = runBlocking {
        val c = client(maxMessages = 2).also { it.identify("u", "jwt") }
        for (id in listOf("a", "b", "c")) gw.push(message(id))
        eventually("three deliveries") { gw.events().size == 3 }
        eventually("trimmed") { c.messages.value.map { it.deliveryId } == listOf("b", "c") }
        c.close()
    }

    @Test fun droppedConnectionReconnects() = runBlocking {
        val c = signedIn()
        gw.socket!!.close(1001, "drop")
        eventually("disconnected") { c.status.value == ConnectionStatus.DISCONNECTED }
        eventually("reconnected") { gw.upgrades.size == 2 && c.status.value == ConnectionStatus.CONNECTED }
        c.close()
    }

    @Test fun resetClosesAndClears() = runBlocking {
        val c = signedIn()
        gw.push(message("d1"))
        eventually("message") { c.messages.value.isNotEmpty() }
        c.reset()
        assertEquals(ConnectionStatus.IDLE, c.status.value)
        assertNull(c.identity.value)
        assertTrue(c.messages.value.isEmpty())
        eventually("close frame") { gw.frames.last() == "41" }
        c.close()
    }

    @Test fun registerAndUnregisterDevice() = runBlocking {
        val before = client()
        assertFailsWith<OnchainSuiteException> { before.registerDevice("abc") }

        val c = signedIn()
        c.registerDevice("fcm-token-1")
        val register = gw.http.last()
        assertEquals("/api/v1/inapp/push/device", register.requestUrl!!.encodedPath)
        assertEquals("POST", register.method)
        assertEquals("Bearer sess", register.getHeader("Authorization"))
        assertNull(register.getHeader("x-publishable-key"))
        val body = gw.body(register)
        assertEquals("fcm-token-1", body.str("token"))
        assertEquals("android", body.str("platform"))
        assertEquals("com.example.app", body.str("appId"))

        c.unregisterDevice("fcm-token-1")
        val unregister = gw.http.last()
        assertEquals("/api/v1/inapp/push", unregister.requestUrl!!.encodedPath)
        assertEquals("DELETE", unregister.method)
        assertEquals("fcm-token-1", gw.body(unregister).str("token"))
        c.close()
    }

    @Test fun aNewSignInReplacesTheOldSession() = runBlocking {
        val c = signedIn()
        val first = gw.socket!!
        c.identify("user_2", "jwt2")
        assertEquals(Identity.User("user_2"), c.identity.value)
        assertEquals(2, gw.upgrades.size)
        // Anything the old socket says is ignored.
        first.send("""42["PUSH",{"deliveryId":"stale"}]""")
        delay(150)
        assertTrue(c.messages.value.isEmpty())
        c.close()
    }

    @Test fun concurrentSignInsLastOneWins() = runBlocking {
        val c = client()
        val a = async { runCatching { c.identify("user_a", "jwt") } }
        val b = async { c.identify("user_b", "jwt") }
        b.await(); a.await()
        assertEquals(Identity.User("user_b"), c.identity.value)
        assertEquals(ConnectionStatus.CONNECTED, c.status.value)
        c.close()
    }

    @Test fun errorMapping() {
        assertEquals("RATE_LIMITED", ApiClient.error(429, JsonObject(emptyMap())).code)
        assertEquals("INTERNAL_ERROR", ApiClient.error(503, JsonObject(emptyMap())).code)
        assertEquals("a; b", ApiClient.error(400, Json.parseToJsonElement("""{"message":["a","b"]}""").jsonObject).message)
        assertEquals("Request failed with status 418", ApiClient.error(418, JsonObject(emptyMap())).message)
    }
}
