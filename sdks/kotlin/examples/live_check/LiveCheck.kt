// Runs the Kotlin SDK against a real OnchainSuite environment (staging). Reads
// ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL and
// ONCHAINSUITE_USER_SIGNING_SECRET, prints PASS or FAIL per step, and exits 1
// on any failure. Never prints the key or the secret.
//
//   ./gradlew liveCheck
package com.onchainsuite.livecheck

import com.onchainsuite.OnchainSuite
import com.onchainsuite.OnchainSuiteException
import com.onchainsuite.PushMessage
import kotlin.system.exitProcess

private var failed = false

private fun step(name: String, body: () -> Unit) {
    try {
        body()
        println("PASS $name")
    } catch (e: Throwable) {
        failed = true
        val why = if (e is OnchainSuiteException) "${e.code} (status ${e.status}, request ${e.requestId}): ${e.message}" else e.toString()
        println("FAIL $name: $why")
    }
}

private fun check(ok: Boolean, what: String) { if (!ok) throw IllegalStateException(what) }

public fun main() {
    val secret = System.getenv("ONCHAINSUITE_USER_SIGNING_SECRET").orEmpty()
    if (System.getenv("ONCHAINSUITE_API_KEY").isNullOrEmpty() || System.getenv("ONCHAINSUITE_BASE_URL").isNullOrEmpty() || secret.isEmpty()) {
        println("FAIL setup: set ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL and ONCHAINSUITE_USER_SIGNING_SECRET")
        exitProcess(1)
    }
    val client = OnchainSuite() // key and base URL from the environment
    val stamp = System.nanoTime()
    val userId = "sdk-kotlin-live-$stamp"
    val idem = "sdk-kotlin-live-idem-$stamp"

    step("track") {
        val r = client.inApp.track(userId, "sdk_live_check", traits = mapOf("plan" to "pro"), payload = mapOf("sdk" to "kotlin"), idempotencyKey = idem)
        check(r.accepted || r.deduplicated, "track was neither accepted nor deduplicated: $r")
    }
    step("track deduplicated") {
        val r = client.inApp.track(userId, "sdk_live_check", idempotencyKey = idem)
        check(r.deduplicated, "repeat was not deduplicated: $r")
    }
    step("traits set") { client.inApp.setTraits(userId, mapOf("tier" to "gold", "beta" to true)) }
    step("traits unset") { client.inApp.setTraits(userId, mapOf("tier" to null)) }
    step("unsubscribe") { check(!client.inApp.setSubscription(userId, false).subscribed, "still subscribed") }
    step("resubscribe") { check(client.inApp.setSubscription(userId, true).subscribed, "not subscribed") }
    step("personal identifier rejected") {
        try {
            client.inApp.setTraits(userId, mapOf("email" to "someone@example.com"))
            throw IllegalStateException("email trait was accepted")
        } catch (e: OnchainSuiteException) {
            check(e.code == "PERSONAL_IDENTIFIER_REJECTED", "want PERSONAL_IDENTIFIER_REJECTED, got ${e.code}")
        }
    }
    step("push") {
        client.inApp.push(PushMessage(userId = userId, title = "Kotlin SDK live check", body = "Sent by examples/live_check."))
    }
    step("erase") { client.inApp.eraseUser(userId) }
    step("createUserToken") {
        val token = OnchainSuite.createUserToken(userId, secret, expiresInSeconds = 600)
        check(token.count { it == '.' } == 2, "token is not a compact JWT")
    }
    exitProcess(if (failed) 1 else 0)
}
