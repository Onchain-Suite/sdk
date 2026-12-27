import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventType, Notification } from "@onchainsuite/sdk";
import { createInAppStore } from "./store";
import { makeFakeClient, msg, T0 } from "./test/fake-client";

describe("createInAppStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts idle with nothing signed in", () => {
    const { client } = makeFakeClient();
    const store = createInAppStore(client);
    expect(store.getSnapshot()).toEqual({
      status: "idle",
      identity: null,
      messages: [],
      error: null,
    });
  });

  it("identify: connecting → connected, records the user", async () => {
    const { client } = makeFakeClient();
    const store = createInAppStore(client);
    const statuses: string[] = [];
    store.subscribe(() => statuses.push(store.getSnapshot().status));

    await store.identify({ userId: " u1 ", userToken: "jwt" });

    expect(client.identify).toHaveBeenCalledWith({
      userId: " u1 ",
      userToken: "jwt",
    });
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(store.getSnapshot().identity).toEqual({
      kind: "user",
      userId: "u1",
    });
  });

  it("start: records the wallet and requires an address", async () => {
    const { client } = makeFakeClient();
    const store = createInAppStore(client);
    await expect(store.start("  ")).rejects.toThrow(
      /wallet address is required/,
    );
    expect(client.start).not.toHaveBeenCalled();

    await store.start(" 0xAbC ");
    expect(client.start).toHaveBeenCalledWith("0xAbC");
    expect(store.getSnapshot()).toMatchObject({
      status: "connected",
      identity: { kind: "wallet", walletAddress: "0xAbC" },
    });
  });

  it("stays connecting when the client resolves before the socket connects", async () => {
    const { client } = makeFakeClient();
    client.identify.mockImplementationOnce(async () => {});
    const store = createInAppStore(client);
    await store.identify({ userId: "u1", userToken: "jwt" });
    expect(store.getSnapshot().status).toBe("connecting");
  });

  it("a failed sign-in surfaces the error and rethrows", async () => {
    const { client } = makeFakeClient();
    client.identify.mockRejectedValueOnce(new Error("Invalid user token"));
    const store = createInAppStore(client);
    await expect(
      store.identify({ userId: "u1", userToken: "bad" }),
    ).rejects.toThrow("Invalid user token");
    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      identity: null,
      error: { message: "Invalid user token" },
    });
  });

  it("a slow failed sign-in does not overwrite a newer one", async () => {
    const { client } = makeFakeClient();
    let failFirst!: (e: Error) => void;
    client.identify.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (failFirst = reject)),
    );
    const store = createInAppStore(client);
    const first = store.identify({ userId: "old", userToken: "t" });
    await store.identify({ userId: "new", userToken: "t" });
    failFirst(new Error("late"));
    await expect(first).rejects.toThrow("late");
    expect(store.getSnapshot()).toMatchObject({
      status: "connected",
      identity: { kind: "user", userId: "new" },
      error: null,
    });
  });

  it("tracks disconnected and error after connecting, ignores them when signed out", async () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    fire("disconnected", {});
    fire("error", new Error("x"));
    expect(store.getSnapshot().status).toBe("idle");

    await store.identify({ userId: "u1", userToken: "jwt" });
    fire("disconnected", { reason: "transport close" });
    expect(store.getSnapshot().status).toBe("disconnected");
    fire("error", { message: "xhr poll error" });
    expect(store.getSnapshot()).toMatchObject({
      status: "error",
      error: { message: "xhr poll error" },
    });
    fire("connected", {});
    expect(store.getSnapshot()).toMatchObject({
      status: "connected",
      error: null,
    });
  });

  it("ignores the old session's disconnect while a new sign-in is connecting", async () => {
    const { client, fire } = makeFakeClient();
    client.identify.mockImplementationOnce(async () => {
      fire("disconnected", { reason: "io client disconnect" });
      fire("connected", {});
    });
    const store = createInAppStore(client);
    const statuses: string[] = [];
    store.subscribe(() => statuses.push(store.getSnapshot().status));
    await store.identify({ userId: "u1", userToken: "jwt" });
    expect(statuses).toEqual(["connecting", "connected"]);
  });

  it("keeps messages in arrival order, deduped by deliveryId", async () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    await store.identify({ userId: "u1", userToken: "jwt" });
    fire("notification", msg("a"));
    fire("notification", msg("b"));
    fire("notification", msg("a", { title: "replayed" }));
    fire("notification", { nope: true });
    fire("notification", null);
    expect(store.getSnapshot().messages.map((m) => m.deliveryId)).toEqual([
      "a",
      "b",
    ]);
    expect(store.getSnapshot().messages[0].title).toBe("Title a");
  });

  it("drops a message that arrives already expired", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    fire(
      "notification",
      msg("old", { expiresAt: new Date(T0 - 1).toISOString() }),
    );
    expect(store.getSnapshot().messages).toEqual([]);
  });

  it("keeps a message with a missing or unparseable expiry", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    fire("notification", msg("a", { expiresAt: "" }));
    fire("notification", msg("b", { expiresAt: "not a date" }));
    vi.advanceTimersByTime(365 * 86_400_000);
    store.pruneExpired();
    expect(store.getSnapshot().messages).toHaveLength(2);
  });

  it("removes messages when they expire, on a timer", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    fire(
      "notification",
      msg("short", { expiresAt: new Date(T0 + 1000).toISOString() }),
    );
    fire(
      "notification",
      msg("long", { expiresAt: new Date(T0 + 60_000).toISOString() }),
    );
    const seen: number[] = [];
    store.subscribe(() => seen.push(store.getSnapshot().messages.length));

    vi.advanceTimersByTime(999);
    expect(store.getSnapshot().messages).toHaveLength(2);
    vi.advanceTimersByTime(10);
    expect(store.getSnapshot().messages.map((m) => m.deliveryId)).toEqual([
      "long",
    ]);
    vi.advanceTimersByTime(60_000);
    expect(store.getSnapshot().messages).toEqual([]);
    expect(seen).toEqual([1, 0]);
  });

  it("caps the list, dropping the oldest", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client, { maxMessages: 2 });
    ["a", "b", "c"].forEach((id) => fire("notification", msg(id)));
    expect(store.getSnapshot().messages.map((m) => m.deliveryId)).toEqual([
      "b",
      "c",
    ]);
  });

  it("markViewed reports once per delivery, and only for known messages", () => {
    const { client, fire, reports } = makeFakeClient();
    const store = createInAppStore(client);
    fire("notification", msg("a"));
    store.markViewed("a");
    store.markViewed("a");
    store.markViewed("unknown");
    expect(reports).toEqual([{ deliveryId: "a", type: "viewed" }]);
  });

  it("dismiss reports and removes; a replay of it stays gone", () => {
    const { client, fire, reports } = makeFakeClient();
    const store = createInAppStore(client);
    fire("notification", msg("a"));
    fire("notification", msg("b"));
    store.dismiss("a");
    store.dismiss("a");
    fire("notification", msg("a"));
    expect(reports).toEqual([{ deliveryId: "a", type: "dismissed" }]);
    expect(store.getSnapshot().messages.map((m) => m.deliveryId)).toEqual([
      "b",
    ]);
  });

  it("click reports clicked then opens the CTA url", async () => {
    const { client, fire, reports } = makeFakeClient();
    const order: string[] = [];
    client.report.mockImplementation((n: Notification, type: EventType) => {
      reports.push({ deliveryId: n.deliveryId, type });
      order.push(`report:${type}`);
    });
    const openUrl = vi.fn(async (url: string) => {
      order.push(`open:${url}`);
    });
    const store = createInAppStore(client, { openUrl });
    fire(
      "notification",
      msg("a", { cta: { label: "Go", url: "myapp://offer/1" } }),
    );
    fire("notification", msg("b"));

    await store.click("a");
    await store.click("b");
    await store.click("missing");

    expect(order).toEqual([
      "report:clicked",
      "open:myapp://offer/1",
      "report:clicked",
    ]);
    expect(openUrl).toHaveBeenCalledTimes(1);
    // Clicking does not remove the message: the app decides (e.g. dismiss after).
    expect(store.getSnapshot().messages).toHaveLength(2);
  });

  it("click reports but does not open a link with an unsafe scheme", async () => {
    const { client, fire, reports } = makeFakeClient();
    const openUrl = vi.fn();
    const store = createInAppStore(client, { openUrl });
    fire(
      "notification",
      msg("a", { cta: { label: "Go", url: "java\tscript:void(0)" } }),
    );
    await store.click("a");
    expect(reports).toEqual([{ deliveryId: "a", type: "clicked" }]);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("click without an openUrl still reports", async () => {
    const { client, fire, reports } = makeFakeClient();
    const store = createInAppStore(client);
    fire(
      "notification",
      msg("a", { cta: { label: "Go", url: "https://x.io" } }),
    );
    await store.click("a");
    expect(reports).toEqual([{ deliveryId: "a", type: "clicked" }]);
  });

  it("click surfaces an openUrl failure to the caller", async () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client, {
      openUrl: async () => {
        throw new Error("no handler");
      },
    });
    fire("notification", msg("a", { cta: { label: "Go", url: "x://y" } }));
    await expect(store.click("a")).rejects.toThrow("no handler");
  });

  it("a new sign-in clears the previous user's messages and view history", async () => {
    const { client, fire, reports } = makeFakeClient();
    const store = createInAppStore(client);
    await store.identify({ userId: "u1", userToken: "t" });
    fire("notification", msg("a"));
    store.markViewed("a");
    await store.identify({ userId: "u2", userToken: "t" });
    expect(store.getSnapshot().messages).toEqual([]);
    fire("notification", msg("a"));
    store.markViewed("a");
    expect(reports.filter((r) => r.type === "viewed")).toHaveLength(2);
  });

  it("signs the user out when the session can no longer be renewed", async () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    await store.identify({ userId: "u1", userToken: "jwt" });
    fire("notification", msg("d1"));
    fire("session_ended", { userId: "u1" });
    expect(store.getSnapshot()).toMatchObject({
      status: "idle",
      identity: null,
      messages: [],
    });
    expect(store.getSnapshot().error?.message).toMatch(/sign in again/);

    await store.identify({ userId: "u1", userToken: "jwt2" });
    expect(store.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("reset calls the client and returns to idle, even if the client throws", async () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    await store.identify({ userId: "u1", userToken: "t" });
    fire("notification", msg("a"));
    await store.reset();
    expect(client.reset).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toEqual({
      status: "idle",
      identity: null,
      messages: [],
      error: null,
    });

    await store.identify({ userId: "u1", userToken: "t" });
    client.reset.mockRejectedValueOnce(new Error("offline"));
    await expect(store.reset()).rejects.toThrow("offline");
    expect(store.getSnapshot().identity).toBeNull();
  });

  it("getSnapshot is stable between changes (useSyncExternalStore contract)", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    const a = store.getSnapshot();
    expect(store.getSnapshot()).toBe(a);
    fire("notification", msg("a"));
    const b = store.getSnapshot();
    expect(b).not.toBe(a);
    expect(store.getSnapshot()).toBe(b);
    store.markViewed("a");
    expect(store.getSnapshot()).toBe(b);
  });

  it("unsubscribe stops notifications; a throwing listener does not break others", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    const good = vi.fn();
    store.subscribe(() => {
      throw new Error("boom");
    });
    const off = store.subscribe(good);
    fire("notification", msg("a"));
    expect(good).toHaveBeenCalledTimes(1);
    off();
    fire("notification", msg("b"));
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("destroy detaches from the client; attach re-attaches once", () => {
    const { client, fire, listenerCount } = makeFakeClient();
    const store = createInAppStore(client);
    expect(listenerCount()).toBe(5);
    store.attach();
    expect(listenerCount()).toBe(5);
    store.destroy();
    expect(listenerCount()).toBe(0);
    fire("notification", msg("a"));
    expect(store.getSnapshot().messages).toEqual([]);
    store.attach();
    fire("notification", msg("b"));
    expect(store.getSnapshot().messages.map((m) => m.deliveryId)).toEqual([
      "b",
    ]);
  });

  it("destroy cancels the expiry timer", () => {
    const { client, fire } = makeFakeClient();
    const store = createInAppStore(client);
    fire(
      "notification",
      msg("a", { expiresAt: new Date(T0 + 1000).toISOString() }),
    );
    store.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});
