import { StrictMode } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Linking, Platform } from "react-native";
import {
  OnchainSuiteProvider,
  appOrigin,
  useInAppMessages,
  useOnchainSuite,
  useRegisterDevice,
  type ProviderClient,
  type UseInAppMessages,
  type UseOnchainSuite,
  type UseRegisterDevice,
} from "./index";
import { makeFakeClient, msg } from "./test/fake-client";

// The core client is constructed for real in one test; capture its options.
const constructed: Array<{ key: string; opts: Record<string, unknown> }> = [];
vi.mock("@onchainsuite/sdk", async (importOriginal) => {
  const real = await importOriginal<typeof import("@onchainsuite/sdk")>();
  class SpyOnchainSuite extends real.OnchainSuite {
    constructor(key: string, opts: Record<string, unknown>) {
      super(key, opts);
      constructed.push({ key, opts });
    }
  }
  return { ...real, OnchainSuite: SpyOnchainSuite };
});

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function fakeProviderClient() {
  const fake = makeFakeClient();
  const extra = {
    registerDevice: vi.fn(async () => {}),
    unregisterDevice: vi.fn(async () => {}),
  };
  Object.assign(fake.client, extra);
  return {
    ...fake,
    client: fake.client as typeof fake.client & typeof extra & ProviderClient,
  };
}

interface Captured {
  os?: UseOnchainSuite;
  inapp?: UseInAppMessages;
  device?: UseRegisterDevice;
}

function Probe({ into }: { into: Captured }) {
  into.os = useOnchainSuite();
  into.inapp = useInAppMessages();
  into.device = useRegisterDevice();
  return null;
}

function render(el: React.ReactElement) {
  let r!: TestRenderer.ReactTestRenderer;
  act(() => {
    r = TestRenderer.create(el);
  });
  return r;
}

describe("React Native provider and hooks", () => {
  afterEach(() => {
    Platform.OS = "ios";
    vi.mocked(Linking.openURL).mockClear();
    constructed.length = 0;
  });

  it("builds the core client with display off, push off and an app:// Origin", () => {
    const got: Captured = {};
    render(
      <OnchainSuiteProvider
        publishableKey="pk_test_rn"
        apiBaseUrl="https://api.example.com"
        appId="com.example.app"
      >
        <Probe into={got} />
      </OnchainSuiteProvider>,
    );
    expect(constructed).toHaveLength(1);
    expect(constructed[0].key).toBe("pk_test_rn");
    expect(constructed[0].opts).toMatchObject({
      apiBaseUrl: "https://api.example.com",
      display: false,
      push: false,
      extraHeaders: { Origin: "app://com.example.app" },
    });
    expect(got.os?.status).toBe("idle");
    expect(appOrigin("x.y")).toBe("app://x.y");
  });

  it("requires apiBaseUrl and appId", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(
        <OnchainSuiteProvider
          publishableKey="pk_test_rn"
          apiBaseUrl=""
          appId="a.b"
        />,
      ),
    ).toThrow(/apiBaseUrl is required/);
    expect(() =>
      render(
        <OnchainSuiteProvider
          publishableKey="pk_test_rn"
          apiBaseUrl="https://x"
          appId=""
        />,
      ),
    ).toThrow(/appId is required/);
    err.mockRestore();
  });

  it("hooks outside the provider throw a clear error", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Probe into={{}} />)).toThrow(
      /must be used inside <OnchainSuiteProvider>/,
    );
    err.mockRestore();
  });

  it("identify → status, messages render, and the actions report", async () => {
    const { client, fire, reports } = fakeProviderClient();
    const got: Captured = {};
    render(
      <OnchainSuiteProvider
        publishableKey="pk_test_rn"
        apiBaseUrl="https://x"
        appId="com.example.app"
        client={client}
      >
        <Probe into={got} />
      </OnchainSuiteProvider>,
    );
    expect(got.os?.client).toBe(client);

    await act(async () => {
      await got.os!.identify({ userId: "u1", userToken: "jwt" });
    });
    expect(got.os?.status).toBe("connected");
    expect(got.os?.identity).toEqual({ kind: "user", userId: "u1" });

    act(() => {
      fire(
        "notification",
        msg("a", { cta: { label: "Go", url: "myapp://a" } }),
      );
      fire("notification", msg("b"));
    });
    expect(got.inapp?.messages.map((m) => m.deliveryId)).toEqual(["a", "b"]);

    act(() => got.inapp!.markViewed("a"));
    await act(async () => {
      await got.inapp!.click("a");
    });
    expect(Linking.openURL).toHaveBeenCalledWith("myapp://a");
    act(() => got.inapp!.dismiss("b"));
    expect(got.inapp?.messages.map((m) => m.deliveryId)).toEqual(["a"]);
    expect(reports.map((r) => `${r.deliveryId}:${r.type}`)).toEqual([
      "a:viewed",
      "a:clicked",
      "b:dismissed",
    ]);

    await act(async () => {
      await got.os!.reset();
    });
    expect(got.os?.status).toBe("idle");
    expect(got.inapp?.messages).toEqual([]);
  });

  it("an openUrl prop replaces Linking.openURL", async () => {
    const { client, fire } = fakeProviderClient();
    const openUrl = vi.fn();
    const got: Captured = {};
    render(
      <OnchainSuiteProvider
        publishableKey="pk_test_rn"
        apiBaseUrl="https://x"
        appId="a.b"
        client={client}
        openUrl={openUrl}
      >
        <Probe into={got} />
      </OnchainSuiteProvider>,
    );
    act(() =>
      fire(
        "notification",
        msg("a", { cta: { label: "Go", url: "https://x.io" } }),
      ),
    );
    await act(async () => {
      await got.inapp!.click("a");
    });
    expect(openUrl).toHaveBeenCalledWith("https://x.io");
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("useRegisterDevice passes Platform.OS and the provider's appId", async () => {
    const { client } = fakeProviderClient();
    const got: Captured = {};
    render(
      <OnchainSuiteProvider
        publishableKey="pk_test_rn"
        apiBaseUrl="https://x"
        appId="com.example.app"
        client={client}
      >
        <Probe into={got} />
      </OnchainSuiteProvider>,
    );
    await got.device!.register("apns-token");
    expect(client.registerDevice).toHaveBeenCalledWith(
      "apns-token",
      "ios",
      "com.example.app",
    );

    Platform.OS = "android";
    await got.device!.register("fcm-token");
    expect(client.registerDevice).toHaveBeenLastCalledWith(
      "fcm-token",
      "android",
      "com.example.app",
    );

    await got.device!.unregister("fcm-token");
    expect(client.unregisterDevice).toHaveBeenCalledWith("fcm-token");

    Platform.OS = "web";
    expect(() => got.device!.register("t")).toThrow(
      /only supported on iOS and Android/,
    );
  });

  it("survives a StrictMode mount/unmount/remount and detaches on unmount", () => {
    const { client, fire, listenerCount } = fakeProviderClient();
    const got: Captured = {};
    const r = render(
      <StrictMode>
        <OnchainSuiteProvider
          publishableKey="pk_test_rn"
          apiBaseUrl="https://x"
          appId="a.b"
          client={client}
        >
          <Probe into={got} />
        </OnchainSuiteProvider>
      </StrictMode>,
    );
    expect(listenerCount()).toBe(4);
    act(() => fire("notification", msg("a")));
    expect(got.inapp?.messages).toHaveLength(1);

    act(() => r.unmount());
    expect(listenerCount()).toBe(0);
  });
});
