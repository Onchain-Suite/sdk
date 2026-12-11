// Live check against a real API (staging). Prints PASS/FAIL per step and exits
// 1 on any failure. Never prints a key.
//
//   ONCHAINSUITE_PUBLISHABLE_KEY=pk_live_...   the workspace's publishable key
//   ONCHAINSUITE_API_BASE_URL=https://...      the API host, without /api/v1
//   ONCHAINSUITE_APP_ID=com.example.app        allowed as app://<id> for the key's environment
//   ONCHAINSUITE_WALLET=0x...                  a throwaway wallet
//   ONCHAINSUITE_SIGNER=/path/to/signer        prints the wallet's signature of stdin
//   ONCHAINSUITE_API_KEY=sk_live_...           optional: sends a real message to the wallet
//
//   ./gradlew liveCheck
package com.onchainsuite.inapp.livecheck

import com.onchainsuite.inapp.ConnectionStatus
import com.onchainsuite.inapp.OnchainSuiteException
import com.onchainsuite.inapp.OnchainSuiteInApp
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import kotlin.system.exitProcess

private fun need(name: String): String =
    System.getenv(name)?.takeIf { it.isNotBlank() } ?: run { System.err.println("Set $name"); exitProcess(1) }

private val publishableKey = need("ONCHAINSUITE_PUBLISHABLE_KEY")
private val baseUrl = need("ONCHAINSUITE_API_BASE_URL")
private val appId = need("ONCHAINSUITE_APP_ID")
private val wallet = need("ONCHAINSUITE_WALLET")
private val signer = need("ONCHAINSUITE_SIGNER")
private val secretKey: String? = System.getenv("ONCHAINSUITE_API_KEY")?.takeIf { it.isNotBlank() }
private val secrets = listOfNotNull(publishableKey, secretKey)
private var failed = false

private fun sign(message: String): String {
    val process = ProcessBuilder(signer).start()
    process.outputStream.use { it.write(message.toByteArray()) }
    val out = process.inputStream.bufferedReader().readText().trim()
    process.waitFor()
    return out
}

private suspend fun step(name: String, body: suspend () -> String) {
    try {
        val detail = body()
        println("PASS  $name" + if (detail.isEmpty()) "" else "  ($detail)")
    } catch (e: Throwable) {
        failed = true
        var text = if (e is OnchainSuiteException) "${e.code} ${e.status}: ${e.message}" else e.toString()
        secrets.forEach { text = text.replace(it, "[redacted]") }
        println("FAIL  $name  ($text)")
    }
}

private fun expect(ok: Boolean, what: String) { if (!ok) throw IllegalStateException(what) }

private fun client(appId: String) = OnchainSuiteInApp(
    OnchainSuiteInApp.Configuration(
        publishableKey = publishableKey, apiBaseUrl = baseUrl, appId = appId,
        signMessage = { message, _ -> sign(message) },
    ),
)

private suspend fun waitFor(ms: Long, condition: () -> Boolean): Boolean {
    val end = System.currentTimeMillis() + ms
    while (System.currentTimeMillis() < end) { if (condition()) return true; delay(100) }
    return condition()
}

private fun sendMessage(title: String) {
    val body = buildJsonObject {
        put("walletAddress", wallet); put("title", title); put("body", "Sent by the Kotlin live check")
        put("ctaLabel", "Open"); put("ctaUrl", "https://onchainsuite.com/?kotlin-live-check")
    }.toString().toRequestBody("application/json".toMediaType())
    val request = Request.Builder().url(baseUrl.trimEnd('/') + "/api/v1/inapp/push")
        .header("Authorization", "Bearer $secretKey").post(body).build()
    OkHttpClient().newCall(request).execute().use {
        if (!it.isSuccessful) throw IllegalStateException("push returned ${it.code}: ${it.body?.string()}")
    }
}

public fun main(): Unit = runBlocking {
    step("unregistered app ID is refused") {
        val other = client("com.onchainsuite.notallowed")
        try {
            other.start(wallet)
        } catch (e: OnchainSuiteException) {
            return@step "${e.code} ${e.status}"
        } finally {
            other.close()
        }
        throw IllegalStateException("signed in anyway")
    }

    delay(11_000) // the challenge endpoint allows 3 per 10 s per wallet

    val inApp = client(appId)
    step("wallet sign-in with the allowed app ID connects") {
        inApp.start(wallet)
        expect(inApp.status.value == ConnectionStatus.CONNECTED, "status is ${inApp.status.value}")
        ""
    }
    if (inApp.status.value != ConnectionStatus.CONNECTED) exitProcess(1)

    if (secretKey != null) {
        val title = "Kotlin live check ${System.currentTimeMillis() / 1000}"
        step("message sent to the wallet arrives") {
            sendMessage(title)
            expect(waitFor(20_000) { inApp.messages.value.any { it.title == title } }, "no message within 20 s")
            ""
        }
        inApp.messages.value.firstOrNull { it.title == title }?.let { m ->
            step("view, click and dismiss") {
                inApp.markViewed(m.deliveryId)
                val url = inApp.click(m.deliveryId)
                expect(url == "https://onchainsuite.com/?kotlin-live-check", "cta url $url")
                inApp.dismiss(m.deliveryId)
                expect(inApp.messages.value.none { it.deliveryId == m.deliveryId }, "still listed")
                delay(1_000)
                expect(inApp.status.value == ConnectionStatus.CONNECTED, "connection dropped after reporting")
                ""
            }
        }
    } else {
        println("SKIP  message delivery (set ONCHAINSUITE_API_KEY)")
    }

    step("register and unregister an FCM token") {
        val token = "kotlin-live-check-" + java.util.UUID.randomUUID()
        inApp.registerDevice(token)
        inApp.unregisterDevice(token)
        ""
    }

    step("reset closes the session") {
        inApp.reset()
        expect(inApp.status.value == ConnectionStatus.IDLE && inApp.identity.value == null, "status ${inApp.status.value}")
        ""
    }
    inApp.close()
    exitProcess(if (failed) 1 else 0)
}
