# OnchainSuite for iOS (Swift)

OnchainSuite in-app messages for iOS apps: sign a user in, keep a live connection, hold the messages for your UI and report what the user did with them.

- **Your UI.** The package ships no views. `messages` is plain data you render with SwiftUI or UIKit.
- **No dependencies.** The live connection runs on `URLSessionWebSocketTask`.
- **Web2 users and wallets.** Sign in a user with a token your server signs, or a wallet with your own signer.

iOS 15+ (macOS 12+ for tests). Swift 5.9+; the library also builds in Swift 6 language mode.

## Install

Swift Package Manager. Until the package is published, add it as a local package from this folder (`native/swift`) in Xcode (**File › Add Package Dependencies… › Add Local…**), or in `Package.swift`:

```swift
.package(path: "../sdk/native/swift"),
// target dependency:
.product(name: "OnchainSuite", package: "OnchainSuite"),
```

## Allow your app ID

A native app has no web origin, so every request and the live connection identify themselves as `Origin: app://<appId>`, where `appId` is your bundle identifier. In the dashboard, under **Settings › In-app**, add `app://<your bundle ID>` (for example `app://com.example.app`) as an allowed origin, under the environment that matches your publishable key: `pk_live_` keys need it under production.

If it is missing, sign-in fails with `UNAUTHORIZED` (or `SERVER_DISCONNECT` if the connection is refused after sign-in).

## Create the client

Create one and keep it for the app's lifetime, for example as a SwiftUI `@StateObject` or an environment object:

```swift
import OnchainSuite
import SwiftUI

@main
struct MyApp: App {
    @StateObject private var inApp = OnchainSuiteInApp(configuration: .init(
        publishableKey: "pk_live_...",
        apiBaseURL: URL(string: "https://api.onchainsuite.com")!, // no /api/v1
        appId: Bundle.main.bundleIdentifier!
    ))

    var body: some Scene {
        WindowGroup { ContentView().environmentObject(inApp) }
    }
}
```

| Option | Required | What it does |
| --- | --- | --- |
| `publishableKey` | yes | Your workspace's `pk_live_…` / `pk_test_…` key. |
| `apiBaseURL` | yes | The API host, without `/api/v1`. |
| `appId` | yes | Sent as `Origin: app://<appId>` and with device registrations. |
| `signMessage` | for wallets | `(message, walletAddress) async throws -> signature`. Needed by `start(walletAddress:)`. |
| `maxMessages` | no | Most messages kept; oldest dropped first. Default 50. |
| `urlSession` | no | The session for HTTP and the WebSocket. Default `.shared`. |
| `connectTimeout` | no | How long sign-in waits for the live connection. Default 8 s. |

The client is `@MainActor` and an `ObservableObject` publishing `status` (`idle`, `connecting`, `connected`, `disconnected`, `error`), `identity`, `messages` and `lastError`.

## Sign in a web2 user

The user token is signed **on your server** with your user signing secret (`uis_live_…`), never in the app. Every OnchainSuite server SDK has `createUserToken`; any HS256 JWT with `sub` set to the user ID works.

```swift
// After your own login:
let (userId, userToken) = try await myServer.onchainSuiteToken()
try await inApp.identify(userId: userId, userToken: userToken)
```

`identify` returns once the live connection is up. It throws an `OnchainSuiteError` when the token is refused, the app ID is not allowed, or the network fails. If the connection is merely slow, it returns after `connectTimeout` with `status == .connecting` and keeps trying.

### Staying signed in

The client renews its session by itself: each token lasts an hour, and one sign-in can be renewed for up to 7 days. After that, or if the session is ended on the server, the user is signed out here and `onSessionEnded` is called. Call `identify` with a fresh `userToken`, or `start`, to sign in again. `reset` ends the session on the server too.

### Wallets

Pass `signMessage` (from WalletConnect, Privy, Dynamic, a Solana wallet, …), then call `start(walletAddress:)`:

```swift
let inApp = OnchainSuiteInApp(configuration: .init(
    publishableKey: "pk_live_...",
    apiBaseURL: URL(string: "https://api.onchainsuite.com")!,
    appId: Bundle.main.bundleIdentifier!,
    signMessage: { message, address in try await wallet.personalSign(message, address) }
))
try await inApp.start(walletAddress: address)
```

## Show messages

`messages` holds the live messages, oldest first; expired and dismissed ones are already gone. Report what the user does:

- `markViewed(deliveryId)` reports `viewed`, once per message however often you call it.
- `dismiss(deliveryId)` reports `dismissed` and removes the message.
- `click(deliveryId)` reports `clicked` and returns the CTA URL for you to open. It does not remove the message. Web links, relative paths and deep links (`myapp://…`) are returned as sent; a message whose link uses a `javascript:`, `data:`, `vbscript:`, `file:` or `blob:` scheme arrives without its CTA.

`delivered` is reported for you when a message arrives.

```swift
struct InAppBanner: View {
    @EnvironmentObject var inApp: OnchainSuiteInApp
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let m = inApp.messages.last {
            VStack(alignment: .leading, spacing: 8) {
                Text(m.title).font(.headline)
                Text(m.body)
                HStack {
                    if let cta = m.cta {
                        Button(cta.label) {
                            if let url = inApp.click(m.deliveryId) { openURL(url) }
                        }
                    }
                    Button("Dismiss") { inApp.dismiss(m.deliveryId) }
                }
            }
            .padding()
            .onAppear { inApp.markViewed(m.deliveryId) }
        }
    }
}
```

UIKit apps can set `inApp.onMessage = { message in … }` instead of observing `messages`.

## Push notifications

Messages arrive over the live connection while the app is open. To reach the user when it is closed, register the APNs device token after sign-in, **on every launch**: tokens rotate, and re-registering is how a new one is noticed. Repeat calls update the same device.

```swift
func application(_ application: UIApplication,
                 didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    Task { @MainActor in
        try? await inApp.registerDevice(token: deviceToken)
    }
}
```

Keep the last token you registered: you need it to unregister on logout.

## Log out

Unregister the device first, while the session is still signed in, then reset:

```swift
try? await inApp.unregisterDevice(token: lastDeviceToken)
await inApp.reset() // closes the session and clears messages
```

Skip `unregisterDevice` and this device keeps receiving pushes for the previous user.

## Development

```sh
swift build
swift test
```

The tests drive the Socket.IO layer with a fake WebSocket and stub HTTP with a `URLProtocol`, so they need no network.

`Examples/LiveCheck` runs the real flow against an API (staging) with a throwaway wallet: an unregistered app ID is refused, the allowed one connects, a message sent with a secret key arrives and is viewed, clicked and dismissed, an APNs token registers and unregisters, and reset closes the session. See the top of `Examples/LiveCheck/main.swift` for the environment variables, then `swift run onchainsuite-live-check`.

## How the live connection works

The gateway speaks Socket.IO v4. This package implements the part it needs over a WebSocket (Engine.IO protocol 4, WebSocket transport only): the handshake with the session token, ping/pong, events, acknowledgements and reconnecting with backoff (1 s doubling to 15 s, ±50 %). A server-side close (for example an app ID that is not allowed) is final and is not retried, like socket.io-client.
