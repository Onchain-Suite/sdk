import { beforeEach, describe, expect, it, vi } from "vitest";
import { OnchainSuite, type Notification } from "./index";

// jsdom may lack rAF depending on version — polyfill so the renderer runs.
(globalThis as unknown as { requestAnimationFrame?: unknown })
  .requestAnimationFrame ??= (cb: (t: number) => void) => setTimeout(() => cb(0), 0);

/** A fake socket.io `io` factory we can drive from tests. */
function makeFakeIo() {
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  const emitted: Array<{ event: string; args: unknown[] }> = [];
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
    hasHandler: (e: string) => (handlers[e]?.length ?? 0) > 0,
  };
  const io = () => socket;
  return { io, socket, emitted };
}

const jsonRes = (data: unknown) => ({
  ok: true,
  json: async () => ({ success: true, data }),
});

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const samplePush: Notification = {
  deliveryId: "d1",
  campaignRunId: "c1",
  walletAddress: "0xWALLET",
  title: "Hello",
  body: "You have a new reward",
  cta: { label: "Claim", url: "https://x.io" },
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
};

describe("OnchainSuite SDK", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("requires a publishable key", () => {
    expect(() => new OnchainSuite("")).toThrow();
    expect(() => new OnchainSuite("nope")).toThrow();
    expect(() => new OnchainSuite("pk_test_ok")).not.toThrow();
  });

  it("sends extraHeaders on the auth calls, without letting them replace the SDK's own", async () => {
    const fake = makeFakeIo();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ message: "sign me" }))
      .mockResolvedValueOnce(
        jsonRes({ token: "tok", wsUrl: "https://api.x/api/v1/inapp/register" })
      );
    vi.stubGlobal("fetch", fetchMock);
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://api.x",
      display: false,
      push: false,
      ioClient: fake.io,
      signMessage: async () => "0xsig",
      extraHeaders: { Origin: "app://com.example.app", "x-publishable-key": "pk_evil" },
    });
    const started = os.start("0xWALLET");
    await tick();
    fake.socket.connected = true;
    fake.socket.trigger("connect");
    await started;
    for (const [, init] of fetchMock.mock.calls) {
      const h = (init as { headers: Record<string, string> }).headers;
      expect(h.Origin).toBe("app://com.example.app");
      expect(h["x-publishable-key"]).toBe("pk_test_abc");
    }
  });

  it("runs challenge → sign → verify → connect and reports delivered", async () => {
    const fake = makeFakeIo();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ message: "sign me" }))
      .mockResolvedValueOnce(
        jsonRes({ token: "tok", wsUrl: "https://api.x/api/v1/inapp/register" })
      );
    vi.stubGlobal("fetch", fetchMock);

    const onNotification = vi.fn();
    const signMessage = vi.fn(async () => "0xsig");
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://api.x",
      display: false,
      ioClient: fake.io,
      signMessage,
      onNotification,
    });

    const started = os.start("0xWALLET");
    await tick(); // let challenge/sign/verify/openSocket run
    fake.socket.connected = true;
    fake.socket.trigger("connect");
    await started;

    // Auth used the publishable-key header + right endpoints.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [challengeUrl, challengeInit] = fetchMock.mock.calls[0];
    expect(challengeUrl).toBe("https://api.x/api/v1/inapp/challenge");
    expect(
      (challengeInit as { headers: Record<string, string> }).headers[
        "x-publishable-key"
      ]
    ).toBe("pk_test_abc");
    expect(signMessage).toHaveBeenCalledWith("sign me", "0xWALLET");

    // REGISTER sent on connect.
    expect(fake.emitted.find((e) => e.event === "REGISTER")).toBeTruthy();

    // Incoming notification → auto "delivered" report + onNotification called.
    fake.socket.trigger("PUSH", samplePush);
    const delivered = fake.emitted.find(
      (e) =>
        e.event === "EVENT" &&
        (e.args[0] as { type: string }).type === "delivered"
    );
    expect(delivered).toBeTruthy();
    expect(onNotification).toHaveBeenCalledOnce();
  });

  it("renders a toast when display is enabled", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonRes({ message: "m" }))
        .mockResolvedValueOnce(jsonRes({ token: "t", wsUrl: "https://a/x" }))
    );
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://a",
      ioClient: fake.io,
      signMessage: async () => "0xsig",
      display: { position: "top-left", duration: 0 },
    });
    const started = os.start("0xWALLET");
    await tick();
    fake.socket.connected = true;
    fake.socket.trigger("connect");
    await started;

    fake.socket.trigger("PUSH", samplePush);
    // A fixed-position container with the card should be in the DOM.
    const fixed = Array.from(document.body.querySelectorAll("div")).find(
      (d) => (d as HTMLElement).style.position === "fixed"
    );
    expect(fixed).toBeTruthy();
    expect(document.body.textContent).toContain("Hello");
  });

  it("honors onNotification returning false (headless override) — no toast", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonRes({ message: "m" }))
        .mockResolvedValueOnce(jsonRes({ token: "t", wsUrl: "https://a/x" }))
    );
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://a",
      ioClient: fake.io,
      signMessage: async () => "0xsig",
      display: {}, // enabled…
      onNotification: () => false, // …but suppressed per-notification
    });
    const started = os.start("0xWALLET");
    await tick();
    fake.socket.connected = true;
    fake.socket.trigger("connect");
    await started;

    fake.socket.trigger("PUSH", samplePush);
    expect(document.body.textContent).not.toContain("Hello");
  });
});

describe("OnchainSuite SDK: web2 users (identify / reset)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const connect = async (fake: ReturnType<typeof makeFakeIo>, p: Promise<void>) => {
    await tick();
    fake.socket.connected = true;
    fake.socket.trigger("connect");
    await p;
  };

  it("identify posts the user token, opens the socket and registers with no wallet", async () => {
    const fake = makeFakeIo();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ token: "tok", wsUrl: "https://api.x/api/v1/inapp/register" }));
    vi.stubGlobal("fetch", fetchMock);
    const connected = vi.fn();
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://api.x",
      display: false,
      push: false,
      ioClient: fake.io,
    });
    os.on("connected", connected);

    await connect(fake, os.identify({ userId: "user_1", userToken: "jwt" }));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.x/api/v1/inapp/identify");
    expect(JSON.parse((init as { body: string }).body)).toEqual({ userId: "user_1", userToken: "jwt", renewable: true });
    expect(fake.emitted.find((e) => e.event === "REGISTER")?.args[0]).toEqual({});
    expect(connected).toHaveBeenCalledWith({ userId: "user_1" });

    // Interactions carry no wallet: the session names the user.
    fake.socket.trigger("PUSH", { ...samplePush, deliveryId: "d9" });
    const event = fake.emitted.find((e) => e.event === "EVENT");
    expect((event?.args[0] as { walletAddress?: string }).walletAddress).toBeUndefined();
  });

  it("identify refuses a missing user ID or token before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const os = new OnchainSuite("pk_test_abc", { display: false });
    await expect(os.identify({ userId: "", userToken: "t" })).rejects.toThrow(/userId/);
    await expect(os.identify({ userId: "u", userToken: "" })).rejects.toThrow(/userToken/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reset closes the session and forgets the user", async () => {
    const fake = makeFakeIo();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonRes({ token: "tok", wsUrl: "https://api.x/api/v1/inapp/register" })),
    );
    const os = new OnchainSuite("pk_test_abc", {
      apiBaseUrl: "https://api.x",
      display: false,
      push: false,
      ioClient: fake.io,
    });
    await connect(fake, os.identify({ userId: "user_1", userToken: "jwt" }));
    const disconnect = vi.spyOn(fake.socket, "disconnect");
    await os.reset();
    expect(disconnect).toHaveBeenCalled();
    await expect(os.enablePush()).rejects.toThrow(/identify\(\)/);
  });
});
