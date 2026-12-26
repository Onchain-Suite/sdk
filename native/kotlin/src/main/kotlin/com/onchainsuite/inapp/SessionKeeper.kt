package com.onchainsuite.inapp

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import kotlin.random.Random

/**
 * One signed-in session: holds the current token and swaps it for a new one
 * before it runs out, so nobody is asked to sign in again while the app is used.
 *
 * Tokens stay in memory only. A server that cannot renew sends no renewal token,
 * and the session then simply keeps the token it has.
 *
 * Not thread-safe: everything runs on [scope], which must be single-threaded.
 */
internal class SessionKeeper(
    grant: ApiClient.SessionGrant,
    private val api: ApiClient,
    private val scope: CoroutineScope,
    private val now: () -> Instant,
    /** A new token is ready; the live connection needs it too. */
    private val onRenewed: (String) -> Unit,
    /** Renewing is refused for good: the person has to sign in again. */
    private val onEnded: () -> Unit,
) {
    var token: String = grant.token
        private set

    private var renewalToken: String? = null
    private var renewAt = Instant.MAX
    private var expiresAt = Instant.MAX
    private var grantedAt = now()
    private var timer: Job? = null
    private var inFlight: Job? = null
    private var failures = 0
    private var closed = false

    init {
        accept(grant)
    }

    /**
     * The server closed the connection: the token ran out while the app slept, or
     * the session was ended. Renewing tells which, so the next [fresh] does. False
     * when there is no point in connecting again: a server that closes a brand-new
     * session is refusing it.
     */
    fun checkAfterClose(): Boolean {
        if (renewalToken == null) return false
        if (!needsRenewal && now() < grantedAt.plusSeconds(60)) return false
        renewAt = Instant.MIN
        return true
    }

    /** Whether the server is about to refuse this token, or already does, and it can still be renewed. */
    private val needsRenewal: Boolean
        get() = renewalToken != null && now() >= expiresAt.minusSeconds(5)

    /**
     * A token that is still good, renewed first when it is due. The timer can be
     * hours late in a dozing app, so callers ask here before using one.
     */
    suspend fun fresh(): String {
        if (needsRenewal || (renewalToken != null && now() >= renewAt)) renewNow().join()
        return token
    }

    /** Stops renewing and tells the server this session is over. */
    fun close() {
        if (closed) return
        val last = renewalToken
        stop()
        last?.let(::end)
    }

    private fun stop() {
        closed = true
        renewalToken = null
        timer?.cancel()
        timer = null
    }

    /** Outlives [scope]: closing the client must not cancel its own logout. */
    private fun end(renewalToken: String) {
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching { api.publicPost("/api/v1/inapp/session/end", body(renewalToken)) }
        }
    }

    private fun body(renewalToken: String): JsonObject = buildJsonObject { put("renewalToken", renewalToken) }

    /** One request at a time: each renewal token works once. */
    private fun renewNow(): Job =
        inFlight?.takeIf { it.isActive } ?: scope.launch { renewOnce() }.also { inFlight = it }

    private suspend fun renewOnce() {
        val used = renewalToken ?: return
        try {
            val grant = api.grant(api.publicPost("/api/v1/inapp/session/renew", body(used)))
            if (closed) {
                // Signed out while this was on its way: end the session it continued.
                grant.renewalToken?.let(::end)
                return
            }
            failures = 0
            token = grant.token
            accept(grant)
            onRenewed(grant.token)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (closed) return
            if ((e as? OnchainSuiteException)?.status == 401) {
                stop()
                onEnded()
                return
            }
            // Offline, or the server is busy. The same token is safe to send again.
            renewAfter(RETRY_MS[failures.coerceAtMost(RETRY_MS.lastIndex)])
            failures++
        }
    }

    private fun accept(grant: ApiClient.SessionGrant) {
        renewalToken = grant.renewalToken
        grantedAt = now()
        val lifeMs = grant.expiresInSeconds?.let { it * 1_000 }
        if (renewalToken == null || lifeMs == null) {
            renewAt = Instant.MAX
            expiresAt = Instant.MAX
            return
        }
        expiresAt = now().plusMillis(lifeMs)
        // Spread out, so apps opened together do not all renew together.
        // The last tokens of a session are very short: never renew in a tight loop.
        val delayMs = (lifeMs * Random.nextDouble(0.7, 0.8)).toLong().coerceAtLeast(5_000)
        renewAt = now().plusMillis(delayMs)
        renewAfter(delayMs)
    }

    private fun renewAfter(ms: Long) {
        timer?.cancel()
        timer = scope.launch {
            delay(ms)
            renewNow()
        }
    }

    private companion object {
        val RETRY_MS = longArrayOf(5_000, 15_000, 60_000)
    }
}
