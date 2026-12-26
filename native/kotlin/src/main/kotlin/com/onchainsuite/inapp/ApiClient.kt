package com.onchainsuite.inapp

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.io.InterruptedIOException

/**
 * HTTP calls to the in-app API. Every request carries `Origin: app://<appId>`,
 * which the API checks against the workspace's allowed app IDs.
 */
internal class ApiClient(
    private val baseUrl: String,
    private val publishableKey: String,
    private val origin: String,
    private val http: OkHttpClient,
    private val userAgent: String,
) {
    class SessionGrant(
        val token: String,
        val wsUrl: String,
        /** Only from servers that support renewing. */
        val expiresInSeconds: Long?,
        val renewalToken: String?,
    )

    /** A publishable-key call (sign-in and session renewal). */
    suspend fun publicPost(path: String, body: JsonObject): JsonObject =
        send(path, "POST", body, "x-publishable-key" to publishableKey)

    /** A call made with the session token the socket also uses. */
    suspend fun sessionCall(path: String, method: String, token: String, body: JsonObject) {
        send(path, method, body, "Authorization" to "Bearer $token")
    }

    fun grant(data: JsonObject): SessionGrant {
        val token = (data["token"] as? JsonPrimitive)?.contentOrNull
        if (token.isNullOrEmpty()) throw OnchainSuiteException(0, "BAD_RESPONSE", "The API returned no session token")
        return SessionGrant(
            token,
            (data["wsUrl"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
            (data["expiresIn"] as? JsonPrimitive)?.longOrNull,
            (data["renewalToken"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() },
        )
    }

    fun url(path: String): String = baseUrl.trimEnd('/') + path

    private suspend fun send(path: String, method: String, body: JsonObject, auth: Pair<String, String>): JsonObject {
        val request = Request.Builder()
            .url(url(path))
            .method(method, body.toString().toRequestBody(JSON))
            .header("Accept", "application/json")
            .header("Origin", origin)
            .header("User-Agent", userAgent)
            .header(auth.first, auth.second)
            .build()
        return withContext(Dispatchers.IO) {
            val response = try {
                http.newCall(request).execute()
            } catch (e: InterruptedIOException) {
                throw OnchainSuiteException(0, "TIMEOUT", "$method $path timed out")
            } catch (e: IOException) {
                throw OnchainSuiteException(0, "NETWORK_ERROR", e.message ?: "Network error")
            }
            response.use {
                val text = it.body?.string().orEmpty()
                val json = runCatching { parser.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
                if (!it.isSuccessful) throw error(it.code, json)
                (json["data"] as? JsonObject) ?: json
            }
        }
    }

    companion object {
        private val JSON = "application/json".toMediaType()
        private val parser = Json { ignoreUnknownKeys = true }

        /** Same mapping as the server SDKs: the API's code and message when present. */
        fun error(status: Int, body: JsonObject): OnchainSuiteException {
            val err = body["error"] as? JsonObject
            val fallback = when (status) {
                401 -> "UNAUTHORIZED"
                403 -> "FORBIDDEN"
                404 -> "NOT_FOUND"
                429 -> "RATE_LIMITED"
                in 500..599 -> "INTERNAL_ERROR"
                else -> "HTTP_ERROR"
            }
            val code = (err?.get("code") as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: fallback
            fun text(v: JsonElement?): String? = when (v) {
                is JsonPrimitive -> v.contentOrNull?.takeIf { v.isString && it.isNotEmpty() }
                is JsonArray -> v.joinToString("; ") { e -> (e as? JsonPrimitive)?.contentOrNull ?: e.toString() }
                else -> null
            }
            val message = text(err?.get("message")) ?: text(body["message"]) ?: "Request failed with status $status"
            return OnchainSuiteException(status, code, message)
        }
    }
}
