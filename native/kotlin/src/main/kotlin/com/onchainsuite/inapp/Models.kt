package com.onchainsuite.inapp

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.time.Instant
import java.time.format.DateTimeParseException

/**
 * An in-app message as the gateway delivers it.
 *
 * Presentation fields are optional and may grow: render what you recognise and
 * ignore the rest. A message that looks slightly off beats one that never shows.
 */
public data class InAppMessage(
    /** Unique per delivery. Use it for [OnchainSuiteInApp.markViewed], `dismiss` and `click`. */
    val deliveryId: String,
    val campaignRunId: String,
    val title: String,
    val body: String,
    val cta: CallToAction? = null,
    val createdAt: Instant? = null,
    /** After this the message is removed from `messages`. `null` never expires. */
    val expiresAt: Instant? = null,
    /** Rendering contract version. Currently 1. */
    val renderVersion: Int? = null,
    /** "modal", "banner", "slide-in", "inline" or "mobile-push". */
    val placement: String? = null,
    /** Accent colour as a CSS colour string, e.g. "#6d28d9". */
    val accent: String? = null,
    val dismissible: Boolean? = null,
) {
    public data class CallToAction(val label: String, val url: String)

    internal companion object {
        /** Builds a message from the gateway's JSON. Null without a deliveryId. */
        fun fromJson(json: JsonObject): InAppMessage? {
            fun str(key: String) = (json[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val deliveryId = str("deliveryId")?.trim().orEmpty()
            if (deliveryId.isEmpty()) return null
            val cta = (json["cta"] as? JsonObject)?.let { c ->
                val url = (c["url"] as? JsonPrimitive)?.contentOrNull
                if (url.isNullOrBlank() || !isSafeLinkUrl(url)) null
                else CallToAction((c["label"] as? JsonPrimitive)?.contentOrNull.orEmpty(), url)
            }
            return InAppMessage(
                deliveryId = deliveryId,
                campaignRunId = str("campaignRunId").orEmpty(),
                title = str("title").orEmpty(),
                body = str("body").orEmpty(),
                cta = cta,
                createdAt = parseInstant(str("createdAt")),
                expiresAt = parseInstant(str("expiresAt")),
                renderVersion = (json["renderVersion"] as? JsonPrimitive)?.intOrNull,
                placement = str("placement"),
                accent = str("accent"),
                dismissible = (json["dismissible"] as? JsonPrimitive)?.booleanOrNull,
            )
        }
    }
}

private val UNSAFE_SCHEMES = listOf("javascript:", "data:", "vbscript:", "file:", "blob:")

/**
 * False when opening [url] could run script or reach local data. A deny list,
 * the same one the OnchainSuite API uses, so relative paths and app deep links
 * (`myapp://offer/1`) keep working. Whitespace, control and invisible format
 * characters are ignored because URL parsers may drop them.
 */
internal fun isSafeLinkUrl(url: String): Boolean {
    val bare = url.filterNot { it.isWhitespace() || it.isISOControl() || it.category == CharCategory.FORMAT }
    return UNSAFE_SCHEMES.none { bare.startsWith(it, ignoreCase = true) }
}

/** Live-connection state, as a UI wants to show it. */
public enum class ConnectionStatus { IDLE, CONNECTING, CONNECTED, DISCONNECTED, ERROR }

/** Who the current session belongs to. */
public sealed class Identity {
    public data class User(val userId: String) : Identity()
    public data class Wallet(val address: String) : Identity()
}

/** Interaction types reported to the server for analytics. */
public enum class InteractionType(internal val wire: String) {
    DELIVERED("delivered"), VIEWED("viewed"), DISMISSED("dismissed"), CLICKED("clicked")
}

/** An error from the OnchainSuite API or the live connection. */
public class OnchainSuiteException(
    /** HTTP status, or 0 when the request never got a response. */
    public val status: Int,
    /** The API's error code when it sent one, else a status-based fallback. */
    public val code: String,
    message: String,
) : Exception(message)

/** ISO-8601 with or without fractional seconds. Bad input is null, never an error. */
internal fun parseInstant(value: String?): Instant? =
    if (value.isNullOrBlank()) null
    else try { Instant.parse(value) } catch (_: DateTimeParseException) { null }
