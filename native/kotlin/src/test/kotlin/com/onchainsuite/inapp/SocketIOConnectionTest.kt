package com.onchainsuite.inapp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Request
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertTrue

/** A WebSocket the test drives by hand. */
internal class FakeTransport(val request: Request) : WebSocketTransport {
    val sent = mutableListOf<String>()
    var closed = false
    private var listener: WebSocketTransport.Listener? = null

    override fun connect(listener: WebSocketTransport.Listener) { this.listener = listener }
    override fun send(text: String) { sent += text }
    override fun close() { closed = true }

    fun receive(text: String) = listener!!.onText(text)
    fun drop() = listener!!.onClosed(java.io.IOException("connection lost"))
}

@OptIn(ExperimentalCoroutinesApi::class)
class SocketIOConnectionTest {
    private val transports = mutableListOf<FakeTransport>()
    private val request = Request.Builder()
        .url("https://api.example.com/api/v1/inapp/register/?EIO=4&transport=websocket")
        .header("Origin", "app://com.example.app")
        .build()

    private fun TestScope.make(): SocketIOConnection {
        val scope = CoroutineScope(StandardTestDispatcher(testScheduler))
        return SocketIOConnection(
            request, buildJsonObject { put("token", "session-token") }, scope,
            { r -> FakeTransport(r).also { transports += it } },
            reconnectDelayMs = { 10 },
        )
    }

    private val last get() = transports.last()

    private fun TestScope.handshake() {
        last.receive("""0{"sid":"x","pingInterval":25000,"pingTimeout":20000}""")
        last.receive("""40{"sid":"s"}""")
        runCurrent()
    }

    @Test fun reconnectsWithTheNewestToken() = runTest {
        val socket = make()
        socket.beforeReconnect = { socket.auth = buildJsonObject { put("token", "renewed") } }
        socket.connect()
        handshake()
        last.drop()
        runCurrent()
        advanceTimeBy(20)
        runCurrent()
        assertEquals(2, transports.size)
        last.receive("""0{"sid":"x"}""")
        runCurrent()
        assertEquals("""40{"token":"renewed"}""", last.sent.first())
        socket.disconnect()
    }

    @Test fun handshakeSendsAuthThenConnects() = runTest {
        val socket = make()
        var connected = 0
        socket.onConnect = { connected++ }
        socket.connect()
        assertEquals("app://com.example.app", last.request.header("Origin"))
        last.receive("""0{"sid":"x"}""")
        runCurrent()
        assertEquals("""40{"token":"session-token"}""", last.sent.first())
        assertFalse(socket.isConnected)
        last.receive("""40{"sid":"s"}""")
        runCurrent()
        assertTrue(socket.isConnected)
        assertEquals(1, connected)
        socket.disconnect()
    }

    @Test fun answersPings() = runTest {
        val socket = make()
        socket.connect()
        handshake()
        last.receive("2")
        runCurrent()
        assertEquals("3", last.sent.last())
        socket.disconnect()
    }

    @Test fun eventsAndAcks() = runTest {
        val socket = make()
        val got = mutableListOf<Pair<String, Any?>>()
        socket.onEvent = { name, payload -> got += name to payload }
        socket.connect()
        handshake()

        last.receive("""42["PUSH",{"deliveryId":"d1"}]""")
        runCurrent()
        assertEquals("PUSH", got.single().first)
        assertEquals(JsonPrimitive("d1"), (got.single().second as JsonObject)["deliveryId"])

        var reply: Any? = null
        assertTrue(socket.emit("REGISTER", buildJsonObject { put("a", 1) }) { reply = it })
        assertEquals("""420["REGISTER",{"a":1}]""", last.sent.last())
        last.receive("""430[{"ok":true}]""")
        runCurrent()
        assertEquals(JsonPrimitive(true), (reply as JsonObject)["ok"])

        assertTrue(socket.emit("EVENT", buildJsonObject { put("type", "viewed") }))
        assertEquals("""42["EVENT",{"type":"viewed"}]""", last.sent.last())
        socket.disconnect()
    }

    @Test fun emitIsDroppedWhenNotConnected() = runTest {
        assertFalse(make().emit("EVENT", buildJsonObject { put("x", 1) }))
    }

    @Test fun serverDisconnectIsFinal() = runTest {
        val socket = make()
        val reasons = mutableListOf<DisconnectReason>()
        socket.onDisconnect = { reasons += it }
        socket.connect()
        handshake()
        last.receive("41")
        advanceUntilIdle()
        assertEquals(listOf(DisconnectReason.SERVER_DISCONNECT), reasons)
        assertFalse(socket.isConnected)
        assertTrue(last.closed)
        assertEquals(1, transports.size, "must not reconnect after a server disconnect")
    }

    @Test fun droppedSocketReconnects() = runTest {
        val socket = make()
        val reasons = mutableListOf<DisconnectReason>()
        var connects = 0
        socket.onDisconnect = { reasons += it }
        socket.onConnect = { connects++ }
        socket.connect()
        handshake()
        val first = last
        first.drop()
        runCurrent()
        assertEquals(listOf(DisconnectReason.TRANSPORT_CLOSE), reasons)
        advanceTimeBy(11)
        runCurrent()
        assertEquals(2, transports.size)
        assertNotSame(first, last)
        handshake()
        assertEquals("""40{"token":"session-token"}""", last.sent.first())
        assertEquals(2, connects)
        socket.disconnect()
    }

    @Test fun pingTimeoutReconnects() = runTest {
        val socket = make()
        val reasons = mutableListOf<DisconnectReason>()
        socket.onDisconnect = { reasons += it }
        socket.connect()
        last.receive("""0{"sid":"x","pingInterval":1000,"pingTimeout":500}""")
        last.receive("""40{"sid":"s"}""")
        runCurrent()
        val first = last
        advanceTimeBy(1_501)
        runCurrent()
        assertEquals(listOf(DisconnectReason.PING_TIMEOUT), reasons)
        assertTrue(first.closed)
        advanceTimeBy(11)
        runCurrent()
        assertEquals(2, transports.size)
        socket.disconnect()
    }

    @Test fun connectErrorIsReportedAndNotRetried() = runTest {
        val socket = make()
        val errors = mutableListOf<String>()
        socket.onConnectError = { errors += it }
        socket.connect()
        last.receive("""0{"sid":"x"}""")
        last.receive("""44{"message":"Unauthorized"}""")
        advanceUntilIdle()
        assertEquals(listOf("Unauthorized"), errors)
        assertEquals(1, transports.size)
    }

    @Test fun clientDisconnectSendsCloseAndStops() = runTest {
        val socket = make()
        val reasons = mutableListOf<DisconnectReason>()
        socket.onDisconnect = { reasons += it }
        socket.connect()
        handshake()
        val t = last
        socket.disconnect()
        assertEquals("41", t.sent.last())
        assertTrue(t.closed)
        advanceUntilIdle()
        assertEquals(emptyList(), reasons)
        assertEquals(1, transports.size)
    }

    @Test fun socketUrls() {
        val base = "https://api.example.com"
        assertEquals(
            "https://gw.example.com/api/v1/inapp/register/?EIO=4&transport=websocket",
            socketUrl("https://gw.example.com/api/v1/inapp/register", base).toString(),
        )
        assertEquals(
            "https://api.example.com/api/v1/inapp/register/?EIO=4&transport=websocket",
            socketUrl("/api/v1/inapp/register?x=1", base).toString(),
        )
        assertEquals(
            "http://localhost:3000/api/v1/inapp/register/?EIO=4&transport=websocket",
            socketUrl("", "http://localhost:3000").toString(),
        )
        assertEquals(
            "https://gw.example.com/api/v1/inapp/register/?EIO=4&transport=websocket",
            socketUrl("wss://gw.example.com", base).toString(),
        )
    }
}
