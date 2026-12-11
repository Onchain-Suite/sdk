package com.onchainsuite

import java.security.MessageDigest
import java.time.Instant
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private fun hmacSha256(key: String, vararg parts: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    parts.forEach(mac::update)
    return mac.doFinal()
}

internal object UserTokens {
    private val SECRET = Regex("^uis_(live|test)_")
    private const val MAX_LIFETIME = 30L * 24 * 3600
    private const val HEADER = """{"alg":"HS256","typ":"JWT"}"""
    private val b64 = Base64.getUrlEncoder().withoutPadding()

    fun create(userId: String, signingSecret: String, expiresInSeconds: Long, now: Instant): String {
        val sub = requireUserId(userId, "createUserToken")
        require(SECRET.containsMatchIn(signingSecret)) {
            "createUserToken: pass the user signing secret (uis_live_… / uis_test_…), not an API key"
        }
        require(expiresInSeconds in 1..MAX_LIFETIME) {
            "createUserToken: expiresInSeconds must be a whole number from 1 to $MAX_LIFETIME (30 days)"
        }
        val iat = now.epochSecond
        // Written by hand so the bytes match JSON.stringify: keys in sub, iat,
        // exp order, no spaces, raw UTF-8.
        val payload = """{"sub":${jsonString(sub)},"iat":$iat,"exp":${iat + expiresInSeconds}}"""
        val input = b64.encodeToString(HEADER.toByteArray(Charsets.UTF_8)) + "." +
            b64.encodeToString(payload.toByteArray(Charsets.UTF_8))
        return input + "." + b64.encodeToString(hmacSha256(signingSecret, input.toByteArray(Charsets.UTF_8)))
    }
}

/** Webhook verification. The header is `X-OnChain-Signature`. */
public object Webhooks {
    /** The header carrying the signature. */
    public const val SIGNATURE_HEADER: String = "X-OnChain-Signature"

    /** How far a signature's timestamp may be from now, in seconds. */
    public const val DEFAULT_TOLERANCE_SECONDS: Long = 300

    private val DIGITS = Regex("^[0-9]+$")
    private val V1 = Regex("^[0-9a-fA-F]{64}$")

    internal fun verify(
        rawBody: ByteArray,
        header: String?,
        secret: String,
        toleranceSeconds: Long,
        now: Instant,
    ): Map<String, Any?> {
        require(secret.isNotEmpty()) { "verifyWebhook: the endpoint signing secret is required" }
        if (header.isNullOrBlank()) throw WebhookVerificationException("missing $SIGNATURE_HEADER header")

        var tsRaw: String? = null
        var ts = 0L
        val sigs = mutableListOf<ByteArray>()
        for (part in header.split(',')) {
            val eq = part.indexOf('=')
            if (eq < 0) continue
            val k = part.substring(0, eq).trim()
            val v = part.substring(eq + 1).trim()
            when {
                k == "t" && DIGITS.matches(v) -> v.toLongOrNull()?.let { ts = it; tsRaw = v }
                k == "v1" && V1.matches(v) -> sigs += hexToBytes(v)
            }
        }
        val t = tsRaw ?: throw WebhookVerificationException("signature header has no timestamp (t=)")
        if (sigs.isEmpty()) throw WebhookVerificationException("signature header has no v1 signature")

        val expected = hmacSha256(secret, "$t.".toByteArray(Charsets.UTF_8), rawBody)
        var match = false
        for (s in sigs) { // every candidate, no early exit
            match = MessageDigest.isEqual(expected, s) or match
        }
        if (!match) throw WebhookVerificationException("signature does not match the payload")

        if (toleranceSeconds >= 0) {
            val nowSeconds = now.epochSecond + now.nano / 1e9
            if (kotlin.math.abs(nowSeconds - ts) > toleranceSeconds) {
                throw WebhookVerificationException("timestamp is outside the ${toleranceSeconds}s tolerance")
            }
        }

        val event = parseJsonOrNull(String(rawBody, Charsets.UTF_8)) as? kotlinx.serialization.json.JsonObject
            ?: throw WebhookVerificationException("payload is signed but is not a JSON object")
        @Suppress("UNCHECKED_CAST")
        return toPlain(event) as Map<String, Any?>
    }

    private fun hexToBytes(hex: String): ByteArray =
        ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
}
