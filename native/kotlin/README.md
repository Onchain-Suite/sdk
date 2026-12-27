# OnchainSuite for Android (Kotlin)

OnchainSuite in-app messages for Android apps: sign a user in, keep a live connection, hold the messages for your UI and report what the user did with them.

- **Your UI.** The library ships no views. `messages` is a `StateFlow` of plain data you render with Compose or Views.
- **Plain Kotlin.** No Android APIs, so it works in any Android app and its tests run on the JVM. Dependencies: OkHttp (HTTP and WebSocket), kotlinx-coroutines and kotlinx-serialization-json.
- **Web2 users and wallets.** Sign in a user with a token your server signs, or a wallet with your own signer.

Android minSdk 26 (or 21+ with core library desugaring, for `java.time`). Java 11 bytecode.

## Install

Not published yet. Until then, include the project from this folder (`native/kotlin`) in your Gradle build:

```kotlin
// settings.gradle.kts
includeBuild("../sdk/native/kotlin")

// app/build.gradle.kts
dependencies { implementation("com.onchainsuite:onchainsuite-inapp:0.1.0") }
```

## Allow your app ID

A native app has no web origin, so every request and the live connection identify themselves as `Origin: app://<appId>`, where `appId` is your application ID. In the dashboard, under **Settings › In-app**, add `app://<your application ID>` (for example `app://com.example.app`) as an allowed origin, under the environment that matches your publishable key: `pk_live_` keys need it under production.

If it is missing, sign-in fails with `UNAUTHORIZED` (or `SERVER_DISCONNECT` if the connection is refused after sign-in).

## Create the client

Create one for the app's lifetime, for example in your `Application` or a DI singleton:

```kotlin
val inApp = OnchainSuiteInApp(
    OnchainSuiteInApp.Configuration(
        publishableKey = "pk_live_...",
        apiBaseUrl = "https://api.onchainsuite.com", // no /api/v1
        appId = BuildConfig.APPLICATION_ID,
    )
)
```

| Option | Required | What it does |
| --- | --- | --- |
| `publishableKey` | yes | Your workspace's `pk_live_…` / `pk_test_…` key. |
| `apiBaseUrl` | yes | The API host, without `/api/v1`. |
| `appId` | yes | Sent as `Origin: app://<appId>` and with device registrations. |
| `signMessage` | for wallets | `suspend (message, walletAddress) -> signature`. Needed by `start(walletAddress)`. |
| `maxMessages` | no | Most messages kept; oldest dropped first. Default 50. |
| `httpClient` | no | Your app's `OkHttpClient`, to share its pool. |
| `connectTimeoutMs` | no | How long sign-in waits for the live connection. Default 8 s. |

State is exposed as `StateFlow`s: `status` (`IDLE`, `CONNECTING`, `CONNECTED`, `DISCONNECTED`, `ERROR`), `identity`, `messages` and `lastError`. Every method is safe to call from any thread.

## Sign in a web2 user

The user token is signed **on your server** with your user signing secret (`uis_live_…`), never in the app. Every OnchainSuite server SDK has `createUserToken`; any HS256 JWT with `sub` set to the user ID works.

```kotlin
lifecycleScope.launch {
    val (userId, userToken) = myServer.onchainSuiteToken() // after your own login
    inApp.identify(userId, userToken)
}
```

`identify` returns once the live connection is up. It throws an `OnchainSuiteException` when the token is refused, the app ID is not allowed, or the network fails. If the connection is merely slow, it returns after `connectTimeoutMs` with `status == CONNECTING` and keeps trying.

### Staying signed in

The client renews its session by itself: each token lasts an hour, and one sign-in can be renewed for up to 7 days. After that, or if the session is ended on the server, the user is signed out here and `onSessionEnded` is called. Call `identify` with a fresh `userToken`, or `start`, to sign in again. `reset` ends the session on the server too.

### Wallets

Pass `signMessage` (WalletConnect, Privy, Dynamic, a Solana wallet, …), then call `start(walletAddress)`:

```kotlin
val inApp = OnchainSuiteInApp(
    OnchainSuiteInApp.Configuration(
        publishableKey = "pk_live_...",
        apiBaseUrl = "https://api.onchainsuite.com",
        appId = BuildConfig.APPLICATION_ID,
        signMessage = { message, address -> wallet.personalSign(message, address) },
    )
)
inApp.start(address)
```

## Show messages

`messages` holds the live messages, oldest first; expired and dismissed ones are already gone. Report what the user does:

- `markViewed(deliveryId)` reports `viewed`, once per message however often you call it.
- `dismiss(deliveryId)` reports `dismissed` and removes the message.
- `click(deliveryId)` reports `clicked` and returns the CTA URL for you to open. It does not remove the message. Web links, relative paths and deep links (`myapp://…`) are returned as sent; a message whose link uses a `javascript:`, `data:`, `vbscript:`, `file:` or `blob:` scheme arrives without its CTA.

`delivered` is reported for you when a message arrives.

```kotlin
@Composable
fun InAppBanner(inApp: OnchainSuiteInApp) {
    val messages by inApp.messages.collectAsState()
    val context = LocalContext.current
    val m = messages.lastOrNull() ?: return

    LaunchedEffect(m.deliveryId) { inApp.markViewed(m.deliveryId) }
    Column(Modifier.padding(16.dp)) {
        Text(m.title, style = MaterialTheme.typography.titleMedium)
        Text(m.body)
        Row {
            m.cta?.let { cta ->
                TextButton(onClick = {
                    inApp.click(m.deliveryId)?.let { url ->
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    }
                }) { Text(cta.label) }
            }
            TextButton(onClick = { inApp.dismiss(m.deliveryId) }) { Text("Dismiss") }
        }
    }
}
```

View-based apps can collect `messages` in a `lifecycleScope`, or set `inApp.onMessage = { … }` (called on a background thread).

## Push notifications

Messages arrive over the live connection while the app is open. To reach the user when it is closed, register the device's FCM token after sign-in, **on every launch** and whenever it changes. Repeat calls update the same device.

```kotlin
// after sign-in
val token = FirebaseMessaging.getInstance().token.await()
inApp.registerDevice(token)

// in your FirebaseMessagingService
override fun onNewToken(token: String) {
    appScope.launch { runCatching { inApp.registerDevice(token) } }
}
```

Keep the last token you registered: you need it to unregister on logout.

## Log out

Unregister the device first, while the session is still signed in, then reset:

```kotlin
runCatching { inApp.unregisterDevice(lastFcmToken) }
inApp.reset() // closes the session and clears messages
```

Skip `unregisterDevice` and this device keeps receiving pushes for the previous user.

## Development

```sh
./gradlew test
```

The Socket.IO layer is tested with a fake transport on virtual time. The client is tested against a scripted gateway on OkHttp's MockWebServer, over a real WebSocket.

`examples/livecheck` runs the real flow against an API (staging) with a throwaway wallet: an unregistered app ID is refused, the allowed one connects, a message sent with a secret key arrives and is viewed, clicked and dismissed, an FCM token registers and unregisters, and reset closes the session. See the top of `examples/livecheck/LiveCheck.kt` for the environment variables, then `./gradlew liveCheck`.

## How the live connection works

The gateway speaks Socket.IO v4. This library implements the part it needs over an OkHttp WebSocket (Engine.IO protocol 4, WebSocket transport only): the handshake with the session token, ping/pong, events, acknowledgements and reconnecting with backoff (1 s doubling to 15 s, ±50 %). A server-side close (for example an app ID that is not allowed) is final and is not retried, like socket.io-client.
