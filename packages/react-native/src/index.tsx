/**
 * OnchainSuite in-app messages for React Native.
 *
 * A provider and three hooks over the core `@onchainsuite/sdk` client. There
 * are no UI components: you render messages with your own components, so there
 * is no styling surface to fight. Push tokens come from whatever library your
 * app already uses (expo-notifications, @react-native-firebase/messaging) and
 * are handed to `useRegisterDevice()`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Linking, Platform } from "react-native";
import {
  OnchainSuite,
  type Notification,
  type SignMessageFn,
} from "@onchainsuite/sdk";
import {
  createInAppStore,
  type ConnectionStatus,
  type Identity,
  type InAppClient,
  type InAppState,
  type InAppStore,
} from "./store.js";

export {
  createInAppStore,
  type ConnectionStatus,
  type Identity,
  type InAppClient,
  type InAppState,
  type InAppStore,
  type InAppStoreOptions,
} from "./store.js";
export type { Notification } from "@onchainsuite/sdk";

/**
 * What the provider needs from a client. `OnchainSuite` satisfies it; pass your
 * own as `client` to share one instance or to test.
 */
export type ProviderClient = InAppClient &
  Pick<OnchainSuite, "registerDevice" | "unregisterDevice">;

export interface OnchainSuiteProviderProps {
  /** Your workspace's publishable key (`pk_live_…` / `pk_test_…`). */
  publishableKey: string;
  /**
   * The API host, e.g. `https://api.onchainsuite.com` (no `/api/v1`). Required:
   * a native app has no same-origin to fall back to.
   */
  apiBaseUrl: string;
  /**
   * Your bundle identifier / application ID, e.g. `com.example.app`. Sent as
   * the `Origin: app://<appId>` of the live connection (the workspace must
   * allow it under Settings › In-app) and with every device registration.
   */
  appId: string;
  /** A client you created yourself. When set, the key/base URL props are not used to build one. */
  client?: ProviderClient;
  /** Signs the wallet challenge for `start(walletAddress)`. Not needed for `identify`. */
  signMessage?: SignMessageFn;
  /** Opens a message's CTA. Default `Linking.openURL`. */
  openUrl?: (url: string) => unknown;
  /** Verbose console logging from the core client. */
  debug?: boolean;
  children?: ReactNode;
}

interface ContextValue {
  client: ProviderClient;
  store: InAppStore;
  appId: string;
}

const Ctx = createContext<ContextValue | null>(null);

/** The `Origin` the live connection sends from a native app. */
export function appOrigin(appId: string): string {
  return `app://${appId}`;
}

export function OnchainSuiteProvider(props: OnchainSuiteProviderProps) {
  const { appId, children } = props;
  if (!String(appId ?? "").trim()) {
    throw new Error("OnchainSuiteProvider: appId is required");
  }

  // Created once. Changing the key or host after mount is not supported:
  // remount the provider (e.g. with a `key`) to switch workspaces.
  const [client] = useState<ProviderClient>(() => {
    if (props.client) return props.client;
    if (!props.apiBaseUrl) {
      throw new Error(
        "OnchainSuiteProvider: apiBaseUrl is required in React Native (there is no same-origin)",
      );
    }
    return new OnchainSuite(props.publishableKey, {
      apiBaseUrl: props.apiBaseUrl,
      // No DOM: messages are rendered by the app through useInAppMessages().
      display: false,
      // No service worker either; native push goes through registerDevice().
      push: false,
      extraHeaders: { Origin: appOrigin(appId) },
      signMessage: props.signMessage,
      debug: props.debug,
    });
  });

  const openUrlProp = props.openUrl;
  const [store] = useState(() =>
    createInAppStore(client, {
      openUrl: (url) => (openUrlProp ? openUrlProp(url) : Linking.openURL(url)),
    }),
  );

  // Re-attach after a StrictMode remount; detach on unmount. The client is not
  // stopped here: call reset() on logout.
  useEffect(() => {
    store.attach();
    return () => store.destroy();
  }, [store]);

  const value = useMemo(
    () => ({ client, store, appId }),
    [client, store, appId],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function useCtx(hook: string): ContextValue {
  const ctx = useContext(Ctx);
  if (!ctx)
    throw new Error(`${hook}() must be used inside <OnchainSuiteProvider>`);
  return ctx;
}

function useInAppState(store: InAppStore): InAppState {
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

export interface UseOnchainSuite {
  client: ProviderClient;
  status: ConnectionStatus;
  identity: Identity;
  error: Error | null;
  /** Sign in a web2 user with a token your server signed. */
  identify(params: { userId: string; userToken: string }): Promise<void>;
  /** Sign in a wallet. Needs `signMessage` on the provider (or your client). */
  start(walletAddress: string): Promise<void>;
  /** Log out: close the session and clear messages. Unregister the device token first. */
  reset(): Promise<void>;
}

export function useOnchainSuite(): UseOnchainSuite {
  const { client, store } = useCtx("useOnchainSuite");
  const state = useInAppState(store);
  return {
    client,
    status: state.status,
    identity: state.identity,
    error: state.error,
    identify: store.identify,
    start: store.start,
    reset: store.reset,
  };
}

export interface UseInAppMessages {
  /** Live messages, oldest first. Expired and dismissed ones are already removed. */
  messages: Notification[];
  /** Call when a message is on screen. Reports "viewed" once per message. */
  markViewed(deliveryId: string): void;
  /** Reports "dismissed" and removes the message. */
  dismiss(deliveryId: string): void;
  /** Reports "clicked" and opens the CTA url. */
  click(deliveryId: string): Promise<void>;
}

export function useInAppMessages(): UseInAppMessages {
  const { store } = useCtx("useInAppMessages");
  const state = useInAppState(store);
  return {
    messages: state.messages,
    markViewed: store.markViewed,
    dismiss: store.dismiss,
    click: store.click,
  };
}

export interface UseRegisterDevice {
  /** Register this device's native push token (APNs on iOS, FCM on Android). */
  register(token: string): Promise<void>;
  /** Stop native push to this device. Call before reset() on logout. */
  unregister(token: string): Promise<void>;
}

function devicePlatform(): "ios" | "android" {
  const os = Platform.OS;
  if (os === "ios" || os === "android") return os;
  throw new Error(
    `Native push is only supported on iOS and Android, not "${os}"`,
  );
}

export function useRegisterDevice(): UseRegisterDevice {
  const { client, appId } = useCtx("useRegisterDevice");
  const register = useCallback(
    (token: string) => client.registerDevice(token, devicePlatform(), appId),
    [client, appId],
  );
  const unregister = useCallback(
    (token: string) => client.unregisterDevice(token),
    [client],
  );
  return useMemo(() => ({ register, unregister }), [register, unregister]);
}
