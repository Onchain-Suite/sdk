package com.onchainsuite

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Duration
import java.time.Instant
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/**
 * Every failed API call: any non-2xx response, a network failure (code
 * `NETWORK_ERROR`) or a timeout (code `TIMEOUT`). Branch on [code], never on
 * the message. The message never contains the API key.
 */
public open class OnchainSuiteException(
    /** The HTTP status, or 0 when no response arrived. */
    public val status: Int,
    /** The API's machine-readable code, or a fallback derived from [status]. */
    public val code: String,
    message: String,
    /** The API's `error.details`, as plain Kotlin values (maps, lists, strings, numbers, booleans). */
    public val details: Any? = null,
    /** Quote this to support. */
    public val requestId: String? = null,
    /** The `Retry-After` header, when the response carried a usable one. */
    public val retryAfter: Duration? = null,
    cause: Throwable? = null,
) : RuntimeException(message, cause) {
    override fun toString(): String =
        if (status > 0) "OnchainSuiteException($code, $status): $message" else "OnchainSuiteException($code): $message"
}

/**
 * A webhook that is not authentic, is too old, or is not JSON. Answer the
 * request with a 400.
 */
public class WebhookVerificationException(message: String) :
    OnchainSuiteException(0, "WEBHOOK_VERIFICATION_FAILED", message)

internal fun fallbackCode(status: Int): String = when {
    status == 401 -> "UNAUTHORIZED"
    status == 403 -> "FORBIDDEN"
    status == 404 -> "NOT_FOUND"
    status == 429 -> "RATE_LIMITED"
    status >= 500 -> "INTERNAL_ERROR"
    else -> "HTTP_ERROR"
}

/** Maps a non-2xx response, as SPEC.md and the Node SDK's errorFromResponse do. */
internal fun errorFromResponse(
    status: Int,
    rawBody: String,
    header: (String) -> String?,
    now: Instant,
): OnchainSuiteException {
    val body = parseJsonOrNull(rawBody) as? JsonObject
    val errObj = body?.get("error") as? JsonObject

    val code = (errObj?.get("code") as? JsonPrimitive)
        ?.takeIf { it.isString && it.content.isNotEmpty() }?.content
        ?: fallbackCode(status)

    // The API nests its own error object inside error.details
    // ({code, message, details}); the useful details are one level down.
    var details: JsonElement? = errObj?.get("details")
    (details as? JsonObject)?.let { inner ->
        if ("details" in inner && ("code" in inner || "message" in inner)) details = inner["details"]
    }

    // error.message, else body.message (a JSON null counts as absent).
    val rawMessage = errObj?.get("message")?.takeUnless { it is JsonNull }
        ?: body?.get("message")?.takeUnless { it is JsonNull }
    val message = when {
        rawMessage is JsonArray -> rawMessage.joinToString("; ") {
            if (it is JsonPrimitive && it.isString) it.content else it.toString()
        }
        rawMessage is JsonPrimitive && rawMessage.isString && rawMessage.content.isNotEmpty() -> rawMessage.content
        else -> "Request failed with status $status"
    }

    // First non-empty source wins; if it is "unknown" the ID stays unset (no
    // fall-through), as in the Node SDK.
    val meta = body?.get("meta") as? JsonObject
    val firstId = listOf(
        (meta?.get("requestId") as? JsonPrimitive)?.takeIf { it.isString }?.content,
        (body?.get("requestId") as? JsonPrimitive)?.takeIf { it.isString }?.content,
        header("x-request-id"),
    ).firstOrNull { !it.isNullOrEmpty() }
    val requestId = firstId?.takeUnless { it == "unknown" }

    return OnchainSuiteException(
        status = status,
        code = code,
        message = message,
        details = details?.let(::toPlain),
        requestId = requestId,
        retryAfter = parseRetryAfter(header("retry-after"), now),
    )
}

/** Delay-seconds or an HTTP-date (RFC 9110 §10.2.3); a date gives whole seconds from now, rounded up. */
internal fun parseRetryAfter(value: String?, now: Instant): Duration? {
    val v = value?.trim().orEmpty()
    if (v.isEmpty()) return null
    if (v.all { it in '0'..'9' }) return v.toLongOrNull()?.let(Duration::ofSeconds)
    val at = runCatching { ZonedDateTime.parse(v, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant() }.getOrNull()
        ?: return null
    val millis = Duration.between(now, at).toMillis().coerceAtLeast(0)
    return Duration.ofSeconds((millis + 999) / 1000)
}
