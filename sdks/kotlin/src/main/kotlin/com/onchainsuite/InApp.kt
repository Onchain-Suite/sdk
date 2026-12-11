package com.onchainsuite

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import java.time.Instant

/**
 * `client.inApp`: in-app messages for web2 users (no wallet), addressed by YOUR
 * user ID. OnchainSuite stores only a keyed hash of the ID.
 *
 * Personal data is refused: traits and payloads with email, phone, name or
 * address fields fail with code `PERSONAL_IDENTIFIER_REJECTED`. An `sk_test_`
 * key validates every call and writes nothing.
 */
public class InApp internal constructor(private val client: OnchainSuite) {

    /** The answer to [track]. */
    public data class TrackResult(
        val accepted: Boolean,
        val deduplicated: Boolean,
        val idempotencyKey: String?,
        val test: Boolean,
    )

    /** The answer to [setSubscription]. */
    public data class SubscriptionResult(val ok: Boolean, val subscribed: Boolean)

    /**
     * Records an event for a user (`POST /inapp/events`); matching journeys
     * start. The one call retried on 5xx, network errors and timeouts, because
     * the server dedupes it.
     *
     * @param traits non-personal traits merged before the event runs; a null value removes the trait.
     * @param payload event properties journeys can branch on.
     * @param idempotencyKey dedupes repeats server-side.
     * @param occurredAt when it happened (at most 7 days ago). Default now, stamped once so retries dedupe.
     */
    @JvmOverloads
    public fun track(
        userId: String,
        event: String,
        traits: Map<String, Any?>? = null,
        payload: Map<String, Any?>? = null,
        idempotencyKey: String? = null,
        occurredAt: Instant? = null,
    ): TrackResult {
        val id = requireUserId(userId, "track")
        val body = buildMap<String, JsonElement> {
            put("userId", JsonPrimitive(id))
            put("event", JsonPrimitive(event))
            traits?.let { put("traits", toJson(it)) }
            payload?.let { put("payload", toJson(it)) }
            idempotencyKey?.let { put("idempotencyKey", JsonPrimitive(it)) }
            put("occurredAt", JsonPrimitive(isoMillis(occurredAt ?: client.clock())))
        }
        val data = client.send(OnchainSuite.Request("POST", "/inapp/events", JsonObject(body), safeToRepeat = true))
            as? JsonObject
        return TrackResult(
            accepted = data.bool("accepted"),
            deduplicated = data.bool("deduplicated"),
            idempotencyKey = (data?.get("idempotencyKey") as? JsonPrimitive)?.takeIf { it.isString }?.content,
            test = data.bool("test"),
        )
    }

    /** Merges traits for a user (`PATCH /inapp/users/{userId}/traits`). A null value removes that trait. */
    public fun setTraits(userId: String, traits: Map<String, Any?>): Map<String, Any?>? {
        val id = requireUserId(userId, "setTraits")
        val body = JsonObject(mapOf("traits" to toJson(traits)))
        return plainMap(client.send(OnchainSuite.Request("PATCH", "/inapp/users/${pathSegment(id)}/traits", body)))
    }

    /** Opts a user out of (false) or back into (true) in-app messages (`PUT /inapp/users/{userId}/subscription`). */
    public fun setSubscription(userId: String, subscribed: Boolean): SubscriptionResult {
        val id = requireUserId(userId, "setSubscription")
        val body = JsonObject(mapOf("subscribed" to JsonPrimitive(subscribed)))
        val data = client.send(OnchainSuite.Request("PUT", "/inapp/users/${pathSegment(id)}/subscription", body))
            as? JsonObject
        return SubscriptionResult(ok = data.bool("ok"), subscribed = data.bool("subscribed"))
    }

    /**
     * Erases everything held for a user: traits, events, journeys, devices and
     * message history (`DELETE /inapp/users/{userId}`). Cannot be undone.
     */
    public fun eraseUser(userId: String): Map<String, Any?>? {
        val id = requireUserId(userId, "eraseUser")
        return plainMap(client.send(OnchainSuite.Request("DELETE", "/inapp/users/${pathSegment(id)}")))
    }

    /** Sends one in-app message to a user ID or a wallet (`POST /inapp/push`). */
    public fun push(message: PushMessage): Map<String, Any?>? {
        val userId = message.userId?.let(::trimJs).orEmpty()
        val wallet = message.walletAddress?.let(::trimJs).orEmpty()
        require(userId.isNotEmpty() != wallet.isNotEmpty()) { "push: give exactly one of userId or walletAddress" }
        require(userId.length <= MAX_USER_ID_LENGTH) { "push: userId must be at most $MAX_USER_ID_LENGTH characters" }
        val body = buildMap<String, JsonElement> {
            if (userId.isNotEmpty()) put("userId", JsonPrimitive(userId))
            if (wallet.isNotEmpty()) put("walletAddress", JsonPrimitive(wallet))
            message.title?.let { put("title", JsonPrimitive(it)) }
            message.body?.let { put("body", JsonPrimitive(it)) }
            message.templateId?.let { put("templateId", JsonPrimitive(it)) }
            message.variables?.let { put("variables", toJson(it)) }
            message.ctaLabel?.let { put("ctaLabel", JsonPrimitive(it)) }
            message.ctaUrl?.let { put("ctaUrl", JsonPrimitive(it)) }
        }
        return plainMap(client.send(OnchainSuite.Request("POST", "/inapp/push", JsonObject(body))))
    }

    private fun JsonObject?.bool(key: String): Boolean = (this?.get(key) as? JsonPrimitive)?.booleanOrNull ?: false

    @Suppress("UNCHECKED_CAST")
    private fun plainMap(data: JsonElement?): Map<String, Any?>? =
        (data as? JsonObject)?.let { toPlain(it) as Map<String, Any?> }
}

/**
 * One in-app message for [InApp.push]. Set exactly one of [userId] and
 * [walletAddress]. Null fields are not sent.
 *
 * ```kotlin
 * PushMessage(userId = "user_123", title = "Welcome", body = "Thanks for joining")
 * ```
 */
public data class PushMessage @JvmOverloads constructor(
    val userId: String? = null,
    val walletAddress: String? = null,
    val title: String? = null,
    val body: String? = null,
    val templateId: String? = null,
    val variables: Map<String, String>? = null,
    val ctaLabel: String? = null,
    val ctaUrl: String? = null,
) {
    public companion object {
        /** A message to one of your users, for Java callers: `PushMessage.toUser("u").withTitle(...)`. */
        @JvmStatic public fun toUser(userId: String): PushMessage = PushMessage(userId = userId)

        /** A message to a wallet. */
        @JvmStatic public fun toWallet(walletAddress: String): PushMessage = PushMessage(walletAddress = walletAddress)
    }

    public fun withTitle(title: String): PushMessage = copy(title = title)
    public fun withBody(body: String): PushMessage = copy(body = body)
    public fun withTemplate(templateId: String, variables: Map<String, String>? = null): PushMessage =
        copy(templateId = templateId, variables = variables)
    public fun withCta(label: String, url: String): PushMessage = copy(ctaLabel = label, ctaUrl = url)
}

/** Measured in UTF-16 code units, like the API and the Node SDK (Kotlin's String.length). */
internal const val MAX_USER_ID_LENGTH = 256

internal fun requireUserId(userId: String?, fn: String): String {
    val id = trimJs(userId.orEmpty())
    require(id.isNotEmpty()) { "$fn: userId is required" }
    require(id.length <= MAX_USER_ID_LENGTH) { "$fn: userId must be at most $MAX_USER_ID_LENGTH characters" }
    return id
}

/** Trims what JavaScript's String.prototype.trim trims: Unicode whitespace, line terminators and the BOM. */
internal fun trimJs(s: String): String = s.trim { it.isWhitespace() || it == '﻿' }

/** Percent-encodes all but RFC 3986 unreserved characters (A-Z a-z 0-9 - . _ ~), over UTF-8. */
internal fun pathSegment(s: String): String = buildString {
    for (b in s.toByteArray(Charsets.UTF_8)) {
        val c = b.toInt() and 0xFF
        val ch = c.toChar()
        if (ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '-' || ch == '.' || ch == '_' || ch == '~') {
            append(ch)
        } else {
            append('%').append("0123456789ABCDEF"[c shr 4]).append("0123456789ABCDEF"[c and 15])
        }
    }
}
