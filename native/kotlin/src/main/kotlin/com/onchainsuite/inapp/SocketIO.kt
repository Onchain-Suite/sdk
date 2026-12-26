package com.onchainsuite.inapp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * The WebSocket the Socket.IO layer runs on. OkHttp in the app; the same with a
 * scripted server in tests. Callbacks may arrive on any thread: the connection
 * hops onto its own scope before touching state.
 */
internal interface WebSocketTransport {
    fun connect(listener: Listener)
    fun send(text: String)
    fun close()

    interface Listener {
        fun onText(text: String)
        /** Called once when the socket ends for any reason other than [close]. */
        fun onClosed(error: Throwable?)
    }
}

internal typealias TransportFactory = (Request) -> WebSocketTransport

internal class OkHttpTransport(private val client: OkHttpClient, private val request: Request) : WebSocketTransport {
    @Volatile private var socket: WebSocket? = null
    @Volatile private var closed = false

    override fun connect(listener: WebSocketTransport.Listener) {
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!closed) listener.onText(text)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                finish(listener, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = finish(listener, null)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = finish(listener, t)
        })
    }

    private fun finish(listener: WebSocketTransport.Listener, error: Throwable?) {
        if (closed) return
        closed = true
        listener.onClosed(error)
    }

    override fun send(text: String) {
        socket?.send(text)
    }

    override fun close() {
        closed = true
        socket?.close(1000, null)
        socket = null
    }
}

/** Why a connection ended, in socket.io-client's words. */
internal enum class DisconnectReason(val text: String) {
    /** The server closed the session (bad token, app ID not allowed). No reconnect. */
    SERVER_DISCONNECT("io server disconnect"),
    /** The socket dropped. Reconnects. */
    TRANSPORT_CLOSE("transport close"),
    /** The server stopped answering. Reconnects. */
    PING_TIMEOUT("ping timeout"),
}

/**
 * A minimal Socket.IO v4 client (Engine.IO protocol 4, WebSocket transport
 * only), which is all the in-app gateway needs: connect with an auth payload,
 * emit events, receive events, acks, answer pings, reconnect with backoff.
 *
 * Not thread-safe: every method and callback runs on [scope], which must be
 * single-threaded.
 */
internal class SocketIOConnection(
    private val request: Request,
    /** Sent on every connect, so set it to the newest token. */
    var auth: JsonObject,
    private val scope: CoroutineScope,
    private val makeTransport: TransportFactory,
    private val reconnectDelayMs: (Int) -> Long = ::defaultBackoffMs,
) {
    var onConnect: (() -> Unit)? = null
    var onDisconnect: ((DisconnectReason) -> Unit)? = null
    var onConnectError: ((String) -> Unit)? = null
    var onEvent: ((String, JsonElement?) -> Unit)? = null

    var isConnected: Boolean = false
        private set

    private var transport: WebSocketTransport? = null
    /** The connection ended for good: only [connect] opens it again. */
    var stopped = false
        private set
    /** Runs before each reconnect: the token may have run out in the meantime. */
    var beforeReconnect: (suspend () -> Unit)? = null
    private var attempts = 0
    private var pingWatchdog: Job? = null
    private var reconnectJob: Job? = null
    private var pingDeadlineMs = 45_000L
    private var nextAckId = 0
    private val ackHandlers = mutableMapOf<Int, (JsonElement?) -> Unit>()

    fun connect() {
        stopped = false
        open()
    }

    /** Closes for good. No reconnect, no [onDisconnect]. */
    fun disconnect() {
        stopped = true
        reconnectJob?.cancel()
        pingWatchdog?.cancel()
        if (isConnected) transport?.send("41")
        isConnected = false
        ackHandlers.clear()
        transport?.close()
        transport = null
    }

    /** Emits an event. Dropped when not connected. With [ack], the server's reply is passed to it. */
    fun emit(event: String, payload: JsonElement, ack: ((JsonElement?) -> Unit)? = null): Boolean {
        val t = transport
        if (!isConnected || t == null) return false
        val body = buildJsonArray { add(JsonPrimitive(event)); add(payload) }.toString()
        if (ack != null) {
            val id = nextAckId++
            ackHandlers[id] = ack
            t.send("42$id$body")
        } else {
            t.send("42$body")
        }
        return true
    }

    private fun open() {
        val t = makeTransport(request)
        transport = t
        t.connect(object : WebSocketTransport.Listener {
            override fun onText(text: String) {
                scope.launch { if (transport === t) handle(text) }
            }
            override fun onClosed(error: Throwable?) {
                scope.launch { if (transport === t) lost(DisconnectReason.TRANSPORT_CLOSE) }
            }
        })
    }

    private fun handle(text: String) {
        if (text.isEmpty()) return
        val rest = text.substring(1)
        when (text[0]) {
            '0' -> { // Engine.IO open
                val open = parseObject(rest)
                val interval = (open?.get("pingInterval") as? JsonPrimitive)?.doubleOrNull ?: 25_000.0
                val timeout = (open?.get("pingTimeout") as? JsonPrimitive)?.doubleOrNull ?: 20_000.0
                pingDeadlineMs = (interval + timeout).toLong()
                armPingWatchdog()
                transport?.send("40$auth")
            }
            '2' -> { // ping
                transport?.send("3$rest")
                armPingWatchdog()
            }
            '1' -> lost(DisconnectReason.TRANSPORT_CLOSE) // Engine.IO close
            '4' -> handleSocketIO(rest)
            else -> Unit // pong, noop
        }
    }

    private fun handleSocketIO(packet: String) {
        if (packet.isEmpty()) return
        var body = packet.substring(1)
        // A namespace ("/ns,"): the gateway uses "/", but be lenient.
        if (body.startsWith("/")) body.indexOf(',').takeIf { it >= 0 }?.let { body = body.substring(it + 1) }
        val digits = body.takeWhile { it.isDigit() }
        val ackId = digits.toIntOrNull()
        body = body.substring(digits.length)

        when (packet[0]) {
            '0' -> { // CONNECT
                isConnected = true
                attempts = 0
                onConnect?.invoke()
            }
            '1' -> { // DISCONNECT from the server: final.
                shutDown()
                onDisconnect?.invoke(DisconnectReason.SERVER_DISCONNECT)
            }
            '2' -> { // EVENT
                val array = parseArray(body) ?: return
                val name = (array.firstOrNull() as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return
                onEvent?.invoke(name, array.getOrNull(1))
            }
            '3' -> { // ACK for one of our emits
                val handler = ackId?.let { ackHandlers.remove(it) } ?: return
                handler(parseArray(body)?.firstOrNull())
            }
            '4' -> { // CONNECT_ERROR: middleware refused. socket.io-client does not retry these.
                val message = (parseObject(body)?.get("message") as? JsonPrimitive)?.contentOrNull ?: body
                shutDown()
                onConnectError?.invoke(message)
            }
        }
    }

    private fun shutDown() {
        stopped = true
        isConnected = false
        ackHandlers.clear()
        pingWatchdog?.cancel()
        transport?.close()
        transport = null
    }

    private fun armPingWatchdog() {
        pingWatchdog?.cancel()
        val deadline = pingDeadlineMs
        pingWatchdog = scope.launch {
            delay(deadline)
            lost(DisconnectReason.PING_TIMEOUT)
        }
    }

    private fun lost(reason: DisconnectReason) {
        if (stopped) return
        val wasConnected = isConnected
        isConnected = false
        ackHandlers.clear()
        pingWatchdog?.cancel()
        transport?.close()
        transport = null
        if (wasConnected) onDisconnect?.invoke(reason)
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        reconnectJob?.cancel()
        val wait = reconnectDelayMs(attempts++)
        reconnectJob = scope.launch {
            delay(wait.coerceAtLeast(0))
            if (stopped) return@launch
            beforeReconnect?.invoke()
            if (!stopped) open()
        }
    }

    internal companion object {
        private val json = Json { ignoreUnknownKeys = true }

        /** 1 s doubling to 15 s, ±50 %, like the web SDK's socket.io-client settings. */
        fun defaultBackoffMs(attempt: Int): Long {
            val base = min(1000.0 * 2.0.pow(min(attempt, 10)), 15_000.0)
            return (base * Random.nextDouble(0.5, 1.5)).toLong().coerceAtLeast(250)
        }

        fun parseObject(text: String): JsonObject? =
            runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()

        fun parseArray(text: String): JsonArray? =
            runCatching { json.parseToJsonElement(text) as? JsonArray }.getOrNull()
    }
}

/**
 * The WebSocket URL for Engine.IO from the gateway URL the server returns:
 * absolute (`https://host/path`, `wss://…`) or a path resolved against
 * [apiBaseUrl]. Anything else falls back to the default path.
 */
internal fun socketUrl(wsUrl: String, apiBaseUrl: String): HttpUrl? {
    val defaultPath = "/api/v1/inapp/register"
    val raw = wsUrl.trim()
    // OkHttp's HttpUrl only parses http(s); map ws(s) for parsing, OkHttp maps back on connect.
    val asHttp = when {
        raw.startsWith("wss://", ignoreCase = true) -> "https://" + raw.substring(6)
        raw.startsWith("ws://", ignoreCase = true) -> "http://" + raw.substring(5)
        else -> raw
    }
    val base = asHttp.toHttpUrlOrNull()
        ?: run {
            val api = apiBaseUrl.trim().toHttpUrlOrNull() ?: return null
            val path = if (raw.startsWith("/") && !raw.startsWith("//")) raw.substringBefore('?').substringBefore('#') else defaultPath
            api.newBuilder().encodedPath(path.ifEmpty { defaultPath }).query(null).fragment(null).build()
        }
    var path = base.encodedPath
    if (path.isEmpty() || path == "/") path = defaultPath
    if (!path.endsWith("/")) path += "/"
    return base.newBuilder()
        .encodedPath(path)
        .query(null)
        .fragment(null)
        .addQueryParameter("EIO", "4")
        .addQueryParameter("transport", "websocket")
        .build()
}
