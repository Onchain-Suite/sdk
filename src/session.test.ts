import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnchainSuite } from "./index";

const HOUR = 3_600_000;
const API = "https://api.x/api/v1/inapp";

/** The part of socket.io these tests drive, including how it asks for auth. */
function makeFakeIo() {
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  const emitted: Array<[string, unknown]> = [];
  const tokens: string[] = [];
  let opts: { auth?: unknown } = {};
  const socket = {
    connected: false,
    active: true,
    on(e: string, cb: (...a: unknown[]) => void) {
      (handlers[e] ??= []).push(cb);
    },
    emit: (e: string, arg: unknown) => void emitted.push([e, arg]),
    connect: vi.fn(() => ask()),
    disconnect: vi.fn(() => void (socket.connected = false)),
    trigger: (e: string, ...a: unknown[]) => (handlers[e] ?? []).forEach((f) => f(...a)),
  };
  const ask = () => {
    const auth = opts.auth as ((cb: (d: { token: string }) => void) => void) | { token: string };
    if (typeof auth === "function") auth((d) => tokens.push(d.token));
    else tokens.push(auth.token);
  };
  const io = (_uri: string, o?: Record<string, unknown>) => {
    opts = o ?? {};
    ask();
    return socket;
  };
  const connect = () => {
    socket.connected = true;
    socket.active = true;
    socket.trigger("connect");
  };
  return { io, socket, emitted, tokens, connect };
}

type Reply = { status?: number; data?: unknown } | "offline";

function setup(over: { renewable?: boolean } = {}) {
  const io = makeFakeIo();
  const calls: Array<{ path: string; body: Record<string, unknown>; auth?: string }> = [];
  let n = 1;
  let renewReply: (() => Reply | Promise<Reply>) | null = null;
  const grant = () => ({
    token: `t${n}`,
    wsUrl: "https://api.x/api/v1/inapp/register",
    ...(over.renewable === false ? {} : { expiresIn: 3600, renewalToken: `r${n}` }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body?: string; headers: Record<string, string> }) => {
      const path = url.replace(API, "");
      calls.push({ path, body: JSON.parse(init.body ?? "{}"), auth: init.headers.authorization });
      let reply: Reply = { data: path === "/session/end" ? { ended: true } : grant() };
      if (path === "/session/renew") {
        reply = (await renewReply?.()) ?? { data: (n++, grant()) };
      }
      if (reply === "offline") throw new TypeError("Failed to fetch");
      const status = reply.status ?? 200;
      return { ok: status < 400, status, json: async () => ({ data: reply.data }) };
    })
  );
  const os = new OnchainSuite("pk_test_abc", {
    apiBaseUrl: "https://api.x",
    display: false,
    push: false,
    ioClient: io.io,
  });
  const signIn = async () => {
    const started = os.identify({ userId: "u1", userToken: "signed" });
    await vi.advanceTimersByTimeAsync(0);
    io.connect();
    await started;
  };
  return {
    os,
    io,
    calls,
    signIn,
    renews: () => calls.filter((c) => c.path === "/session/renew"),
    onRenew: (f: typeof renewReply) => (renewReply = f),
  };
}

describe("session renewal", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks for a renewable session and renews it before the token runs out", async () => {
    const { signIn, calls, renews, io } = setup();
    await signIn();
    expect(calls[0].body).toMatchObject({ renewable: true });
    await vi.advanceTimersByTimeAsync(0.69 * HOUR);
    expect(renews()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0.12 * HOUR);
    expect(renews().map((c) => c.body)).toEqual([{ renewalToken: "r1" }]);
    // The open socket gets the new token rather than reconnecting.
    expect(io.emitted).toContainEqual(["RENEW", { token: "t2" }]);
    expect(io.socket.connect).not.toHaveBeenCalled();
  });

  it("keeps renewing, each time with the newest renewal token", async () => {
    const { signIn, renews } = setup();
    await signIn();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    const sent = renews().map((c) => c.body.renewalToken);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sent).size).toBe(sent.length);
  });

  it("uses the newest token for push calls and reconnects", async () => {
    const { os, signIn, calls, io } = setup();
    await signIn();
    await vi.advanceTimersByTimeAsync(0.85 * HOUR);
    await os.registerDevice("device", "ios");
    expect(calls.at(-1)?.auth).toBe("Bearer t2");
    io.socket.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(io.tokens).toEqual(["t1", "t2"]);
  });

  it("comes back after the device slept past the end of the token", async () => {
    const { signIn, io, renews } = setup();
    await signIn();
    // Asleep: the clock moves on, no timer runs, and the server closes the socket.
    vi.setSystemTime(Date.now() + 5 * HOUR);
    io.socket.connected = false;
    io.socket.trigger("disconnect", "io server disconnect");
    await vi.advanceTimersByTimeAsync(0);
    expect(renews()).toHaveLength(1);
    expect(io.tokens).toEqual(["t1", "t2"]);
    expect(io.socket.connect).toHaveBeenCalledTimes(1);
  });

  it("does not fight a server that refuses a new session", async () => {
    const { signIn, io } = setup();
    await signIn();
    io.socket.connected = false;
    io.socket.trigger("disconnect", "io server disconnect");
    expect(io.socket.connect).not.toHaveBeenCalled();
  });

  it("finds out at once when the server ends the session elsewhere", async () => {
    const { os, signIn, io, onRenew } = setup();
    const ended = vi.fn();
    os.on("session_ended", ended);
    await signIn();
    await vi.advanceTimersByTimeAsync(0.2 * HOUR);
    onRenew(() => ({ status: 401 }));
    io.socket.connected = false;
    io.socket.trigger("disconnect", "io server disconnect");
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("tries again with the same token when offline, then reconnects a refused socket", async () => {
    const { os, signIn, io, renews, onRenew } = setup();
    const ended = vi.fn();
    os.on("session_ended", ended);
    await signIn();
    onRenew(() => "offline");
    await vi.advanceTimersByTimeAsync(HOUR + 60_000);
    io.socket.connected = false;
    io.socket.active = false;
    io.socket.trigger("connect_error", new Error("Invalid or expired session token"));
    expect(new Set(renews().map((c) => c.body.renewalToken))).toEqual(new Set(["r1"]));
    onRenew(null);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(io.socket.connect).toHaveBeenCalledTimes(1);
    expect(io.tokens.at(-1)).toBe("t2");
    expect(ended).not.toHaveBeenCalled();
  });

  it.each([429, 500, 503])("treats a %i as busy, not as signed out", async (status) => {
    const { os, signIn, onRenew, renews } = setup();
    const ended = vi.fn();
    os.on("session_ended", ended);
    await signIn();
    onRenew(() => ({ status }));
    await vi.advanceTimersByTimeAsync(0.9 * HOUR);
    expect(renews().length).toBeGreaterThan(1);
    expect(ended).not.toHaveBeenCalled();
  });

  it("says so once, and stops, when the session cannot be renewed", async () => {
    const { os, signIn, onRenew, renews, io } = setup();
    const ended = vi.fn();
    os.on("session_ended", ended);
    await signIn();
    onRenew(() => ({ status: 401 }));
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledWith({ userId: "u1" });
    expect(renews()).toHaveLength(1);
    expect(io.socket.disconnect).toHaveBeenCalled();
    await expect(os.registerDevice("d", "ios")).rejects.toThrow(/before registerDevice/);
  });

  it("says the session ended when its last token has no time left", async () => {
    const { os, signIn, onRenew, renews } = setup();
    const ended = vi.fn();
    os.on("session_ended", ended);
    await signIn();
    onRenew(() =>
      renews().length === 1
        ? { data: { token: "last", renewalToken: "r-last", expiresIn: 0 } }
        : { status: 401 }
    );
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(renews()).toHaveLength(2);
  });

  it("sends one renewal when several things need a token at once", async () => {
    const { os, signIn, renews } = setup();
    await signIn();
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await Promise.all([os.registerDevice("a", "ios"), os.registerDevice("b", "ios")]);
    expect(renews()).toHaveLength(1);
  });

  it("ends the session on the server at logout and stops renewing", async () => {
    const { os, signIn, calls, renews } = setup();
    await signIn();
    await os.reset();
    expect(calls.at(-1)).toMatchObject({ path: "/session/end", body: { renewalToken: "r1" } });
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(renews()).toHaveLength(0);
  });

  it("ends a renewal that lands after logout", async () => {
    const { os, signIn, calls, onRenew, io } = setup();
    await signIn();
    let answer!: (r: Reply) => void;
    onRenew(() => new Promise<Reply>((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(0.85 * HOUR);
    await os.reset();
    answer({ data: { token: "late", renewalToken: "r-late", expiresIn: 3600 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.at(-1)).toMatchObject({ path: "/session/end", body: { renewalToken: "r-late" } });
    expect(io.emitted.map(([e]) => e)).not.toContain("RENEW");
  });

  it("works as before with a server that cannot renew", async () => {
    const { os, signIn, calls, renews, io } = setup({ renewable: false });
    await signIn();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(renews()).toHaveLength(0);
    expect(io.tokens).toEqual(["t1"]);
    await os.reset();
    expect(calls.map((c) => c.path)).not.toContain("/session/end");
  });
});
