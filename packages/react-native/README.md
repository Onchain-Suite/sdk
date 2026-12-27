# @onchainsuite/react-native

OnchainSuite in-app messages for React Native and Expo: a provider and three hooks over [`@onchainsuite/sdk`](../../README.md).

- **Your UI.** The package ships no components. Messages come out of a hook as plain data and you render them with your own components.
- **Your push library.** It does not depend on `expo-notifications` or `@react-native-firebase/messaging`. You get the device token with whichever one your app already uses and pass it in.
- **Web2 users and wallets.** Sign in a user with a token your server signs, or a wallet with your own signer.

## Install

```sh
npm install @onchainsuite/react-native @onchainsuite/sdk
```

`react` 18 or later and `react-native` 0.72 or later are peer dependencies. `@onchainsuite/sdk` is a peer too: install it explicitly, as above.

## Allow your app ID

A native app has no web origin, so the live connection identifies itself as `Origin: app://<appId>`, where `appId` is your bundle identifier (iOS) or application ID (Android). The workspace must allow that app ID under **Settings › In-app** in the dashboard, or the connection is refused.

In the dashboard, add `app://<appId>` (for example `app://com.example.app`) as an allowed origin, under the environment that matches your publishable key: `pk_live_` keys need it under production. Add one entry per app ID, so an iOS app and an Android app with different IDs need two.

## Add the provider

```tsx
import { OnchainSuiteProvider } from "@onchainsuite/react-native";

export default function App() {
  return (
    <OnchainSuiteProvider
      publishableKey="pk_live_..."
      apiBaseUrl="https://api.onchainsuite.com" // required: no /api/v1, no same-origin fallback
      appId="com.example.app"
    >
      <Root />
    </OnchainSuiteProvider>
  );
}
```

| Prop | Required | What it does |
| --- | --- | --- |
| `publishableKey` | yes | Your workspace's `pk_live_…` / `pk_test_…` key. |
| `apiBaseUrl` | yes | The API host. A native app has no same-origin to default to. |
| `appId` | yes | Sent as `Origin: app://<appId>` and with every device registration. |
| `signMessage` | for wallets | `(message, walletAddress) => Promise<signature>`. Needed by `start()`. |
| `openUrl` | no | Opens a CTA. Defaults to `Linking.openURL`. |
| `client` | no | An `OnchainSuite` client you built yourself. |
| `debug` | no | Verbose logging from the core client. |

The provider creates its client once. To switch workspaces, remount it (for example with a `key`).

## Sign in a web2 user

The user token is signed **on your server** with your user signing secret (`uis_live_…`), never in the app. With the Node SDK:

```ts
// your server
import { createUserToken } from "@onchainsuite/sdk/server";

app.get("/onchainsuite/token", requireLogin, async (req, res) => {
  const userToken = await createUserToken(req.user.id, process.env.ONCHAINSUITE_USER_SIGNING_SECRET!);
  res.json({ userId: req.user.id, userToken });
});
```

Any server SDK that signs an HS256 JWT with `sub` set to the user ID works the same way.

In the app, fetch the token after your own login and call `identify`:

```tsx
import { useEffect } from "react";
import { useOnchainSuite } from "@onchainsuite/react-native";

function useOnchainSuiteLogin(session: { accessToken: string } | null) {
  const { identify } = useOnchainSuite();
  useEffect(() => {
    if (!session) return;
    (async () => {
      const res = await fetch("https://your.server/onchainsuite/token", {
        headers: { authorization: `Bearer ${session.accessToken}` },
      });
      const { userId, userToken } = await res.json();
      await identify({ userId, userToken });
    })().catch(console.warn);
  }, [session, identify]);
}
```

`useOnchainSuite()` also returns `status` (`idle`, `connecting`, `connected`, `disconnected`, `error`), `identity`, `error`, `start`, `reset` and the underlying `client`.

The session renews itself for up to 7 days. After that, or if it is ended on the server, `identity` becomes `null` and `error` says so: call `identify` with a fresh `userToken`, or `start`, to sign in again.

### Wallets

Pass `signMessage` to the provider (from WalletConnect, Privy, Dynamic, a Solana adapter, and so on), then call `start(walletAddress)`. There is no injected wallet to discover in a native app, so the address is required.

## Show messages

`useInAppMessages()` returns the live messages (oldest first; expired and dismissed ones are already gone) and the three actions that report analytics:

- `markViewed(deliveryId)` reports `viewed`, once per message however often you call it.
- `dismiss(deliveryId)` reports `dismissed` and removes the message.
- `click(deliveryId)` reports `clicked` and opens the CTA url. Web links and deep links (`myapp://…`) open; `javascript:`, `data:`, `vbscript:`, `file:` and `blob:` do not.

```tsx
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { useInAppMessages } from "@onchainsuite/react-native";

export function InAppMessages() {
  const { messages, markViewed, dismiss, click } = useInAppMessages();
  const latest = messages[messages.length - 1];

  useEffect(() => {
    if (latest) markViewed(latest.deliveryId);
  }, [latest, markViewed]);

  if (!latest) return null;
  return (
    <View style={{ padding: 16, margin: 16, borderRadius: 12, backgroundColor: "#111" }}>
      <Text style={{ color: "#fff", fontWeight: "600" }}>{latest.title}</Text>
      <Text style={{ color: "#ccc", marginTop: 4 }}>{latest.body}</Text>
      <View style={{ flexDirection: "row", gap: 12, marginTop: 12 }}>
        {latest.cta ? (
          <Pressable onPress={() => click(latest.deliveryId).catch(console.warn)}>
            <Text style={{ color: "#7cf" }}>{latest.cta.label}</Text>
          </Pressable>
        ) : null}
        <Pressable onPress={() => dismiss(latest.deliveryId)}>
          <Text style={{ color: "#999" }}>Dismiss</Text>
        </Pressable>
      </View>
    </View>
  );
}
```

Clicking does not remove a message; call `dismiss` after `click` if that is what your UI wants.

## Push notifications

Messages arrive in the app over the live connection while it is open. To reach the user when it is closed, register the device's **native** push token (APNs on iOS, FCM on Android) after sign-in. `useRegisterDevice()` sends it with `Platform.OS` and your `appId`.

Register on every launch, not only after the permission prompt: tokens rotate on reinstall and OS upgrades, and re-registering is how a new one is noticed. Repeat calls update the same device.

### With expo-notifications

Use `getDevicePushTokenAsync()`, which returns the native APNs/FCM token. **Not** `getExpoPushTokenAsync()`: an Expo push token only works through Expo's push service.

```tsx
import * as Notifications from "expo-notifications";
import { useEffect } from "react";
import { useOnchainSuite, useRegisterDevice } from "@onchainsuite/react-native";

function usePushRegistration() {
  const { status } = useOnchainSuite();
  const { register } = useRegisterDevice();

  useEffect(() => {
    if (status !== "connected") return;
    (async () => {
      const { granted } = await Notifications.requestPermissionsAsync(); // ask at a moment that makes sense
      if (!granted) return;
      const { data: token } = await Notifications.getDevicePushTokenAsync();
      await register(token);
    })().catch(console.warn);

    const sub = Notifications.addPushTokenListener(({ data }) => {
      register(data).catch(console.warn);
    });
    return () => sub.remove();
  }, [status, register]);
}
```

### With @react-native-firebase/messaging

```tsx
import messaging from "@react-native-firebase/messaging";
import { useEffect } from "react";
import { Platform } from "react-native";
import { useOnchainSuite, useRegisterDevice } from "@onchainsuite/react-native";

function usePushRegistration() {
  const { status } = useOnchainSuite();
  const { register } = useRegisterDevice();

  useEffect(() => {
    if (status !== "connected") return;
    (async () => {
      const auth = await messaging().requestPermission();
      if (auth !== messaging.AuthorizationStatus.AUTHORIZED &&
          auth !== messaging.AuthorizationStatus.PROVISIONAL) return;
      // OnchainSuite sends to iOS through APNs and to Android through FCM,
      // so register the APNs token on iOS and the FCM token on Android.
      const token =
        Platform.OS === "ios" ? await messaging().getAPNSToken() : await messaging().getToken();
      if (token) await register(token);
    })().catch(console.warn);

    // onTokenRefresh reports FCM tokens; on iOS the launch-time register covers rotation.
    return messaging().onTokenRefresh((t) => {
      if (Platform.OS === "android") register(t).catch(console.warn);
    });
  }, [status, register]);
}
```

Keep the last token you registered (for example in your app's storage): you need it to unregister on logout.

## Log out

Unregister the device first, while the session is still signed in, then reset:

```tsx
const { reset } = useOnchainSuite();
const { unregister } = useRegisterDevice();

async function logout(lastPushToken?: string) {
  if (lastPushToken) await unregister(lastPushToken).catch(console.warn);
  await reset(); // closes the session and clears messages
  // ...then your own logout
}
```

Skip `unregister` and this device keeps receiving OS pushes addressed to the previous user, whoever signs in next.

## Without React

The state behind the hooks is a framework-agnostic store you can use directly:

```ts
import { OnchainSuite } from "@onchainsuite/sdk";
import { createInAppStore } from "@onchainsuite/react-native/store";

const client = new OnchainSuite("pk_live_...", {
  apiBaseUrl: "https://api.onchainsuite.com",
  display: false,
  push: false,
  extraHeaders: { Origin: "app://com.example.app" },
});
const store = createInAppStore(client, { openUrl: (url) => console.log("open", url) });
store.subscribe(() => console.log(store.getSnapshot()));
await store.identify({ userId, userToken });
```

`examples/node-smoke.mjs` runs this against a live API in plain Node.

## Development

```sh
npm run build -w @onchainsuite/react-native
npm test -w @onchainsuite/react-native
npm run typecheck -w @onchainsuite/react-native
```

The tests stub `react-native` (`src/test/react-native.mock.ts`) and run the hooks with `react-test-renderer`, so the repo does not install React Native.
