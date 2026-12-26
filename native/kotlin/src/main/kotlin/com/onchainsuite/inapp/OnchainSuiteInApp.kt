package com.onchainsuite.inapp

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import java.time.Instant
import java.util.Collections
import java.util.concurrent.TimeUnit

/**
 * OnchainSuite in-app messages for Android: sign a user in, keep a live
 * connection, hold the messages for your UI and report what the user did.
 *
 * State is exposed as [StateFlow]s, so Compose can `collectAsState()` them. The
 * library ships no UI and uses no Android APIs.
 *
 * ```kotlin
 * val inApp = OnchainSuiteInApp(OnchainSuiteInApp.Configuration(
 *     publishableKey = "pk_live_...",
 *     apiBaseUrl = "https://api.onchainsuite.com",
 *     appId = BuildConfig.APPLICATION_ID,
 * ))
 * inApp.identify(userId = user.id, userToken = tokenFromYourServer)
 * ```
 */
public class OnchainSuiteInApp internal constructor(
    private val config: Configuration,
    private val makeTransport: TransportFactory,
    private val now: () -> Instant,
    dispatcher: CoroutineDispatcher,
) {
    public class Configuration(
        /** Your workspace's `pk_live_…` or `pk_test_…` key. */
        public val publishableKey: String,
        /** The API host, without `/api/v1`. */
        public val apiBaseUrl: String,
        /**
         * Your application ID. Sent as `Origin: app://<appId>`; the workspace
         * must allow it under Settings › In-app.
         */
        public val appId: String,
        /** Signs a wallet challenge: `(message, walletAddress) -> signature`. Needed only for [start]. */
        public val signMessage: (suspend (message: String, walletAddress: String) -> String)? = null,
        /** Most messages kept; the oldest are dropped first. */
        public val maxMessages: Int = 50,
        /** The client for HTTP and the WebSocket. Pass your app's to share its pool. */
        public val httpClient: OkHttpClient = defaultHttpClient,
        /**
         * How long [identify] and [start] wait for the live connection before
         * returning. They return either way; [status] tells you which.
         */
        public val connectTimeoutMs: Long = 8_000,
    )

    @OptIn(ExperimentalCoroutinesApi::class)
    public constructor(configuration: Configuration) : this(
        configuration,
        { request -> OkHttpTransport(configuration.httpClient, request) },
        Instant::now,
        Dispatchers.Default.limitedParallelism(1),
    )

    /** Every piece of session state is touched only on this single-threaded scope. */
    private val confined = dispatcher
    private val scope = CoroutineScope(SupervisorJob() + confined)

    private val _status = MutableStateFlow(ConnectionStatus.IDLE)
    private val _identity = MutableStateFlow<Identity?>(null)
    private val _messages = MutableStateFlow<List<InAppMessage>>(emptyList())
    private val _lastError = MutableStateFlow<Throwable?>(null)

    /** Connection state. */
    public val status: StateFlow<ConnectionStatus> = _status.asStateFlow()
    /** Who is signed in, or null. */
    public val identity: StateFlow<Identity?> = _identity.asStateFlow()
    /** Received messages, oldest first, without expired or dismissed ones. */
    public val messages: StateFlow<List<InAppMessage>> = _messages.asStateFlow()
    /** The last connection or sign-in error, if any. */
    public val lastError: StateFlow<Throwable?> = _lastError.asStateFlow()

    /** Called for each new message, after it is added to [messages]. Runs on a background thread. */
    @Volatile public var onMessage: ((InAppMessage) -> Unit)? = null

    /**
     * Called when the session can no longer be renewed (after 7 days, or ended on
     * the server). The user is signed out here: call [identify] or [start] again.
     * Runs on a background thread.
     */
    @Volatile public var onSessionEnded: (() -> Unit)? = null

    private val origin = "app://${config.appId}"
    private val userAgent = "onchainsuite-kotlin/$VERSION"
    private val api = ApiClient(config.apiBaseUrl, config.publishableKey, origin, config.httpClient, userAgent)

    private var socket: SocketIOConnection? = null
    private var session: SessionKeeper? = null
    private val seen = mutableSetOf<String>()
    private val viewed: MutableSet<String> = Collections.synchronizedSet(mutableSetOf())
    /** Bumped on every sign-in and reset, so a stale sign-in cannot win. */
    @Volatile private var generation = 0
    private var expiryJob: Job? = null
    private var connectSignal: CompletableDeferred<Unit>? = null

    // region Sign in and out

    /**
     * Signs in a user without a wallet. [userToken] is signed on your server with
     * your user signing secret (`createUserToken` in any OnchainSuite server SDK),
     * never in the app. A previous session is closed first.
     *
     * @throws OnchainSuiteException when the token or app ID is refused, or the network fails.
     */
    public suspend fun identify(userId: String, userToken: String): Unit = withContext(confined) {
        val id = userId.trim()
        val token = userToken.trim()
        if (id.isEmpty()) throw usage("identify(): userId is required")
        if (token.isEmpty()) {
            throw usage("identify(): userToken is required: sign one on your server with your user signing secret")
        }
        signIn(Identity.User(id)) {
            api.grant(api.publicPost("/api/v1/inapp/identify", buildJsonObject {
                put("userId", id)
                put("userToken", token)
                put("renewable", true)
            }))
        }
    }

    /**
     * Signs in a wallet: asks the API for a challenge, signs it with
     * [Configuration.signMessage], and opens the live connection.
     */
    public suspend fun start(walletAddress: String): Unit = withContext(confined) {
        val wallet = walletAddress.trim()
        if (wallet.isEmpty()) throw usage("start(): a wallet address is required")
        val sign = config.signMessage ?: throw usage("start(): set Configuration.signMessage to sign in a wallet")
        signIn(Identity.Wallet(wallet)) {
            val challenge = api.publicPost("/api/v1/inapp/challenge", buildJsonObject { put("walletAddress", wallet) })
            val message = (challenge["message"] as? JsonPrimitive)?.contentOrNull
                ?: throw OnchainSuiteException(0, "BAD_RESPONSE", "The API returned no challenge")
            val signature = sign(message, wallet)
            api.grant(api.publicPost("/api/v1/inapp/verify", buildJsonObject {
                put("walletAddress", wallet)
                put("signature", signature)
                put("renewable", true)
            }))
        }
    }

    /**
     * Closes the session and clears messages. Unregister the device's push token
     * first ([unregisterDevice]), while the session is still signed in.
     */
    public suspend fun reset(): Unit = withContext(confined) {
        generation++
        closeSession()
        _identity.value = null
        _messages.value = emptyList()
        _lastError.value = null
        _status.value = ConnectionStatus.IDLE
    }

    /** Resets and stops the client's background work. The instance cannot be reused. */
    public fun close() {
        scope.launch {
            generation++
            closeSession()
            _status.value = ConnectionStatus.IDLE
        }.invokeOnCompletion { scope.cancel() }
    }

    // endregion
    // region Messages

    /** Reports `viewed`. Only the first call per message reports. */
    public fun markViewed(deliveryId: String) {
        val message = find(deliveryId) ?: return
        if (!viewed.add(deliveryId)) return
        report(message, InteractionType.VIEWED)
    }

    /** Reports `dismissed` and removes the message. */
    public fun dismiss(deliveryId: String) {
        val message = find(deliveryId) ?: return
        report(message, InteractionType.DISMISSED)
        _messages.update { list -> list.filterNot { it.deliveryId == deliveryId } }
    }

    /**
     * Reports `clicked` and returns the CTA URL for you to open (for example with
     * an `Intent.ACTION_VIEW`). Does not remove the message.
     */
    public fun click(deliveryId: String): String? {
        val message = find(deliveryId) ?: return null
        report(message, InteractionType.CLICKED)
        return message.cta?.url
    }

    /** Drops expired messages now. Also runs on a timer. */
    public fun pruneExpired() {
        val t = now()
        _messages.update { list -> list.filter { (it.expiresAt ?: Instant.MAX) > t } }
        scope.launch { scheduleExpiry() }
    }

    // endregion
    // region Push

    /**
     * Registers this device's FCM token for the signed-in user. Call it on every
     * launch and from `FirebaseMessagingService.onNewToken`: tokens rotate, and
     * re-registering is how a new one is noticed.
     */
    public suspend fun registerDevice(token: String): Unit = withContext(confined) {
        val current = session ?: throw usage("Call identify() or start() before registerDevice()")
        val trimmed = token.trim()
        if (trimmed.isEmpty()) throw usage("A device token is required")
        api.sessionCall("/api/v1/inapp/push/device", "POST", current.fresh(), buildJsonObject {
            put("token", trimmed)
            put("platform", "android")
            put("appId", config.appId)
        })
    }

    /** Stops OS notifications to this device. Call before [reset] on logout. */
    public suspend fun unregisterDevice(token: String): Unit = withContext(confined) {
        val current = session ?: return@withContext
        val trimmed = token.trim()
        if (trimmed.isEmpty()) return@withContext
        api.sessionCall("/api/v1/inapp/push", "DELETE", current.fresh(), buildJsonObject { put("token", trimmed) })
    }

    // endregion
    // region internals

    private suspend fun signIn(who: Identity, authenticate: suspend () -> ApiClient.SessionGrant) {
        val gen = ++generation
        closeSession()
        _identity.value = who
        _messages.value = emptyList()
        _lastError.value = null
        _status.value = ConnectionStatus.CONNECTING
        try {
            val grant = authenticate()
            if (gen != generation) return
            val signal = CompletableDeferred<Unit>()
            connectSignal = signal
            openSocket(grant, gen)
            withTimeoutOrNull(config.connectTimeoutMs) { signal.await() }
            // The server refused the live connection (app ID not allowed, bad
            // token): fail the sign-in rather than return a dead session.
            val refused = _lastError.value
            if (gen == generation && refused != null &&
                (_status.value == ConnectionStatus.ERROR || _status.value == ConnectionStatus.DISCONNECTED)
            ) {
                closeSession()
                throw refused
            }
        } catch (e: Throwable) {
            if (gen == generation) {
                _identity.value = null
                _lastError.value = e
                _status.value = ConnectionStatus.ERROR
            }
            throw e
        }
    }

    private fun openSocket(grant: ApiClient.SessionGrant, gen: Int) {
        val url = socketUrl(grant.wsUrl, config.apiBaseUrl)
            ?: throw OnchainSuiteException(0, "BAD_RESPONSE", "Bad gateway URL: ${grant.wsUrl}")
        val request = Request.Builder().url(url).header("Origin", origin).header("User-Agent", userAgent).build()
        val socket = SocketIOConnection(request, buildJsonObject { put("token", grant.token) }, scope, makeTransport)
        val session = SessionKeeper(
            grant, api, scope, now,
            onRenewed = { token -> if (gen == generation) useRenewedToken(socket, token) },
            onEnded = { if (gen == generation) sessionEnded() },
        )
        this.session = session
        socket.beforeReconnect = { session.fresh() }

        socket.onConnect = {
            if (gen == generation) {
                val register = buildJsonObject {
                    (_identity.value as? Identity.Wallet)?.let { put("walletAddress", it.address) }
                }
                // The gateway accepts the socket first and checks the session and
                // app ID after, closing it if they fail. Its REGISTER reply is the
                // proof the session was accepted, so that is when we are connected.
                socket.emit("REGISTER", register) {
                    if (gen == generation) {
                        _status.value = ConnectionStatus.CONNECTED
                        _lastError.value = null
                        connectSignal?.complete(Unit)
                    }
                }
            }
        }
        socket.onDisconnect = { reason ->
            if (gen == generation && _identity.value != null) {
                _status.value = ConnectionStatus.DISCONNECTED
                if (reason == DisconnectReason.SERVER_DISCONNECT && session.checkAfterClose()) {
                    // Renewing opens the connection again, or says the session has ended.
                    scope.launch { session.fresh() }
                } else if (reason == DisconnectReason.SERVER_DISCONNECT) {
                    _lastError.value = OnchainSuiteException(
                        0, "SERVER_DISCONNECT",
                        "The server closed the session. Check that $origin is an allowed origin for this key's environment.",
                    )
                    connectSignal?.complete(Unit)
                }
            }
        }
        socket.onConnectError = { message ->
            if (gen == generation) {
                _status.value = ConnectionStatus.ERROR
                _lastError.value = OnchainSuiteException(0, "CONNECT_ERROR", message)
                connectSignal?.complete(Unit)
            }
        }
        socket.onEvent = { name, payload ->
            if (gen == generation && name == "PUSH") {
                (payload as? JsonObject)?.let(InAppMessage::fromJson)?.let(::receive)
            }
        }
        this.socket = socket
        socket.connect()
    }

    private fun receive(message: InAppMessage) {
        if (!seen.add(message.deliveryId)) return
        report(message, InteractionType.DELIVERED)
        val t = now()
        if ((message.expiresAt ?: Instant.MAX) <= t) return
        val max = config.maxMessages.coerceAtLeast(1)
        _messages.update { list -> (list.filter { (it.expiresAt ?: Instant.MAX) > t } + message).takeLast(max) }
        scheduleExpiry()
        onMessage?.let { cb -> runCatching { cb(message) } }
    }

    private fun report(message: InAppMessage, type: InteractionType) {
        val event = buildJsonObject {
            put("campaignRunId", message.campaignRunId)
            put("deliveryId", message.deliveryId)
            put("type", type.wire)
            (_identity.value as? Identity.Wallet)?.let { put("walletAddress", it.address) }
        }
        scope.launch { socket?.emit("EVENT", event) }
    }

    private fun find(deliveryId: String): InAppMessage? = _messages.value.firstOrNull { it.deliveryId == deliveryId }

    private fun scheduleExpiry() {
        expiryJob?.cancel()
        val next = _messages.value.mapNotNull { it.expiresAt }.minOrNull() ?: return
        val wait = (next.toEpochMilli() - now().toEpochMilli() + 5).coerceIn(0, 86_400_000)
        expiryJob = scope.launch {
            delay(wait)
            pruneExpired()
        }
    }

    private fun useRenewedToken(socket: SocketIOConnection, token: String) {
        val auth = buildJsonObject { put("token", token) }
        socket.auth = auth
        if (socket.isConnected) socket.emit("RENEW", auth) else if (socket.stopped) socket.connect()
    }

    private fun sessionEnded() {
        generation++
        closeSession()
        _identity.value = null
        _messages.value = emptyList()
        _lastError.value = OnchainSuiteException(401, "SESSION_ENDED", "The session has ended: sign in again")
        _status.value = ConnectionStatus.IDLE
        onSessionEnded?.let { cb -> runCatching { cb() } }
    }

    private fun closeSession() {
        socket?.disconnect()
        socket = null
        session?.close()
        session = null
        seen.clear()
        viewed.clear()
        expiryJob?.cancel()
        expiryJob = null
        connectSignal?.complete(Unit)
        connectSignal = null
    }

    // endregion

    public companion object {
        public const val VERSION: String = "0.1.0"

        internal val defaultHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(20, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS) // above the gateway's 25 s ping interval
                .build()
        }

        internal fun usage(message: String) = OnchainSuiteException(0, "INVALID_ARGUMENT", message)
    }
}
