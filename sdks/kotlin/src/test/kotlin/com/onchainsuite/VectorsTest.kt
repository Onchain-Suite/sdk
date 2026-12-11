package com.onchainsuite

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** Every case in sdks/contract/vectors.json, read by relative path (never a copy). */
class VectorsTest {
    private val vectors = Json.parseToJsonElement(File("../contract/vectors.json").readText()).jsonObject
    private val token = vectors["userToken"]!!.jsonObject
    private val webhook = vectors["webhook"]!!.jsonObject

    @Test
    fun userTokenCases() {
        val secret = token["signingSecret"]!!.jsonPrimitive.content
        val cases = token["cases"]!!.jsonArray
        assert(cases.isNotEmpty())
        for (c in cases.map { it.jsonObject }) {
            val got = OnchainSuite.createUserToken(
                c["userId"]!!.jsonPrimitive.content,
                secret,
                c["expiresIn"]!!.jsonPrimitive.long,
                Instant.ofEpochSecond(c["iat"]!!.jsonPrimitive.long),
            )
            assertEquals(c["token"]!!.jsonPrimitive.content, got, "token for ${c["userId"]}")
        }
    }

    @Test
    fun userTokenRejects() {
        val secret = token["signingSecret"]!!.jsonPrimitive.content
        for (c in token["reject"]!!.jsonArray.map { it.jsonObject }) {
            assertFailsWith<IllegalArgumentException>(c["reason"]!!.jsonPrimitive.content) {
                OnchainSuite.createUserToken(
                    c["userId"]!!.jsonPrimitive.content,
                    c["signingSecret"]?.jsonPrimitive?.content ?: secret,
                    c["expiresIn"]?.jsonPrimitive?.long ?: 3600,
                    Instant.ofEpochSecond(1765368000),
                )
            }
        }
    }

    @Test
    fun webhookValid() {
        val body = webhook["body"]!!.jsonPrimitive.content
        val secret = webhook["secret"]!!.jsonPrimitive.content
        val tolerance = webhook["toleranceSeconds"]!!.jsonPrimitive.int.toLong()
        val expected = Json.parseToJsonElement(body) as JsonObject
        for (c in webhook["valid"]!!.jsonArray.map { it.jsonObject }) {
            val event = OnchainSuite.verifyWebhook(
                body.toByteArray(), c["header"]!!.jsonPrimitive.content, secret, tolerance,
                Instant.ofEpochSecond(c["now"]!!.jsonPrimitive.long),
            )
            assertEquals(toPlain(expected), event)
        }
    }

    @Test
    fun webhookInvalid() {
        val body = webhook["body"]!!.jsonPrimitive.content
        val secret = webhook["secret"]!!.jsonPrimitive.content
        val tolerance = webhook["toleranceSeconds"]!!.jsonPrimitive.int.toLong()
        val cases = webhook["invalid"]!!.jsonArray
        assert(cases.isNotEmpty())
        for (c in cases.map { it.jsonObject }) {
            assertFailsWith<WebhookVerificationException>(c["reason"]!!.jsonPrimitive.content) {
                OnchainSuite.verifyWebhook(
                    body, c["header"]!!.jsonPrimitive.content, secret, tolerance,
                    Instant.ofEpochSecond(c["now"]!!.jsonPrimitive.long),
                )
            }
        }
    }

    @Test
    fun webhookPayloadThatIsNotAnObjectIsRejected() {
        val t = 1765368000L
        val sig = javax.crypto.Mac.getInstance("HmacSHA256").run {
            init(javax.crypto.spec.SecretKeySpec("s".toByteArray(), "HmacSHA256"))
            doFinal("$t.[1]".toByteArray()).joinToString("") { "%02x".format(it) }
        }
        assertFailsWith<WebhookVerificationException> {
            OnchainSuite.verifyWebhook("[1]", "t=$t,v1=$sig", "s", 300, Instant.ofEpochSecond(t))
        }
    }
}
