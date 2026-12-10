// @vitest-environment node
/**
 * The core client must run under React Native: `window` exists but has no DOM,
 * no `open`, no event target; `navigator` exists with no service worker; there
 * is no `location`, `document`, `Notification` or `PushManager`. These tests
 * stand up that environment and drive the identify / start / session path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnchainSuite, splitWsUrl, type Notification } from "./index";

function makeFakeIo() {
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  const calls: Array<{ uri: string; opts: Record<string, unknown> }> = [];
  const socket = {
    connected: false,
    on(e: string, cb: (...a: unknown[]) => void) {
      (handlers[e] ??= []).push(cb);
    },
    emit(e: string, ...args: unknown[]) {
      emitted.push({ event: e, args });
    },
    connect() {},
    disconnect() {
      socket.connected = false;
    },
    trigger(e: string, ...args: unknown[]) {
      (handlers[e] ?? []).forEach((f) => f(...args));
    },
  };
  const io = (uri: string, opts: Record<string, unknown> = {}) => {
    calls.push({ uri, opts });
    // Connect on the next tick, like a real socket.
    setTimeout(() => {
      socket.connected = true;
      socket.trigger("connect");
    }, 0);
    return socket;
  };
  return { io, socket, emitted, calls };
}

const jsonRes = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data }),
});

const push: Notification = {
  deliveryId: "d1",
  campaignRunId: "c1",
  walletAddress: "",
  title: "Hi",
  body: "Body",
  cta: { label: "Open", url: "https://example.com/x" },
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
};

describe("core client under a React Native-like environment", () => {
  beforeEach(() => {
    // RN: `window` is the global object, with none of the DOM on it.
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { product: "ReactNative" });
    vi.stubGlobal("location", undefined);
    vi.stubGlobal("document", undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("identify connects, forwards extraHeaders, and never touches web push", async () => {
    const fake = makeFakeIo();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonRes({ token: "sess", wsUrl: "https://api.x/api/v1/inapp/register" })
    );
    vi.stubGlobal("fetch", fetchMock);

    const os = new OnchainSuite("pk_test_rn", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: fake.io,
      extraHeaders: { Origin: "app://com.example.app" },
    });
    await os.identify({ userId: "u1", userToken: "jwt" });
    await new Promise((r) => setTimeout(r, 10));

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].uri).toBe("https://api.x");
    expect(fake.calls[0].opts.path).toBe("/api/v1/inapp/register");
    expect(fake.calls[0].opts.extraHeaders).toEqual({
      Origin: "app://com.example.app",
    });
    // Only the identify call: no /push/vapid-key lookup without a service worker.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/v1/inapp/identify");
    expect(os.pushStatus()).toBe("unsupported");

    await expect(os.reset()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("omits extraHeaders when none are configured", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        jsonRes({ token: "sess", wsUrl: "https://api.x/api/v1/inapp/register" })
      )
    );
    const os = new OnchainSuite("pk_test_rn", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: fake.io,
    });
    await os.identify({ userId: "u1", userToken: "jwt" });
    expect("extraHeaders" in fake.calls[0].opts).toBe(false);
  });

  it("start(wallet) with signMessage works without any injected wallet", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonRes({ message: "sign me" }))
        .mockResolvedValueOnce(
          jsonRes({ token: "sess", wsUrl: "/api/v1/inapp/register" })
        )
    );
    const signMessage = vi.fn(async () => "0xsig");
    const os = new OnchainSuite("pk_test_rn", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: fake.io,
      signMessage,
    });
    await os.start("0xabc");
    expect(signMessage).toHaveBeenCalledWith("sign me", "0xabc");
    expect(fake.calls[0].uri).toBe("https://api.x");
  });

  it("start() with no address fails cleanly instead of touching window APIs", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const os = new OnchainSuite("pk_test_rn", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: makeFakeIo().io,
    });
    await expect(os.start()).rejects.toThrow("No wallet address available");
  });

  it("NotificationActions.click reports without calling a missing window.open", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        jsonRes({ token: "sess", wsUrl: "https://api.x/api/v1/inapp/register" })
      )
    );
    let clicked: (() => void) | undefined;
    const os = new OnchainSuite("pk_test_rn", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: fake.io,
      onNotification: (_n, actions) => {
        clicked = actions.click;
      },
    });
    await os.identify({ userId: "u1", userToken: "jwt" });
    fake.socket.trigger("PUSH", push);
    expect(clicked).toBeTypeOf("function");
    expect(() => clicked!()).not.toThrow();
    const types = fake.emitted
      .filter((e) => e.event === "EVENT")
      .map((e) => (e.args[0] as { type: string }).type);
    expect(types).toEqual(["delivered", "clicked"]);
  });
});

describe("push support detection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is unsupported, without throwing, when window exists but navigator does not", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", undefined);
    const os = new OnchainSuite("pk_test_rn", { display: false });
    expect(os.pushStatus()).toBe("unsupported");
    await expect(os.disablePush()).resolves.toBeUndefined();
  });
});

describe("splitWsUrl", () => {
  it("splits an absolute URL", () => {
    expect(splitWsUrl("https://api.x/api/v1/inapp/register", "")).toEqual({
      origin: "https://api.x",
      path: "/api/v1/inapp/register",
    });
    expect(splitWsUrl("wss://api.x:8443/ws?x=1", "")).toEqual({
      origin: "wss://api.x:8443",
      path: "/ws",
    });
    expect(splitWsUrl("https://api.x", "")).toEqual({
      origin: "https://api.x",
      path: "/",
    });
  });

  it("resolves a relative path against the fallback origin", () => {
    expect(splitWsUrl("/api/v1/inapp/register#a", "https://b.x")).toEqual({
      origin: "https://b.x",
      path: "/api/v1/inapp/register",
    });
  });

  it("falls back to the default path for junk", () => {
    expect(splitWsUrl("", "https://b.x")).toEqual({
      origin: "https://b.x",
      path: "/api/v1/inapp/register",
    });
  });
});
