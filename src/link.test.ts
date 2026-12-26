import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OnchainSuite, type Notification, type NotificationActions } from "./index";
import { isSafeLinkUrl } from "./link";
import { isSafeLinkUrl as isSafeInReactNative } from "../packages/react-native/src/link";
import { createToastRenderer } from "./renderer";

const SAFE = [
  "https://app.acme.xyz/rewards?u=javascript:1#x",
  "HTTPS://ACME.XYZ",
  "http://localhost:3000/a",
  "//acme.xyz/a",
  "/rewards",
  "rewards/1",
  "?tab=2",
  "#claim",
  "myapp://offer/1",
  "com.acme.app:/offer",
  "wc:abc@2",
  "mailto:a@acme.xyz",
  "database://x",
  "",
  undefined,
  null,
];

const UNSAFE: unknown[] = [
  "javascript:void(0)",
  "JaVaScRiPt:void(0)",
  "  javascript:void(0)",
  "\u0000\u0001javascript:void(0)",
  "java\tscript:void(0)",
  "java\nscript:void(0)",
  "java\r\nscript:void(0)",
  "javascript\t:void(0)",
  "\u00a0javascript:void(0)",
  "java\u200bscript:void(0)",
  "\ufeffjavascript:void(0)",
  ["javascript:void(0)"],
  "data:text/html,x",
  "DATA:image/svg+xml,x",
  "vbscript:x",
  "file:///etc/hosts",
  "blob:https://acme.xyz/1",
];

/** Loads the real service worker file with a stand-in `self`. */
function loadServiceWorker() {
  const handlers: Record<string, (e: unknown) => void> = {};
  const showNotification = vi.fn(async (_title: string, _options: Record<string, unknown>) => {});
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
    registration: { showNotification },
  };
  new Function("self", readFileSync("public/onchainsuite-sw.js", "utf8"))(self);
  const push = (payload: unknown) => {
    handlers.push({ data: { json: () => payload }, waitUntil: () => {} });
    return showNotification.mock.lastCall![1] as { data: { url?: string }; icon?: string };
  };
  return { push };
}

const message = (url: unknown): Notification => ({
  deliveryId: "d1",
  campaignRunId: "c1",
  walletAddress: "0xWALLET",
  title: "Hello",
  body: "Body",
  cta: { label: "Claim", url: url as string },
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});

/** Signs in with a fake socket and returns a function that delivers a message. */
async function connect(options: Partial<ConstructorParameters<typeof OnchainSuite>[1]> = {}) {
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  const socket = {
    connected: true,
    on: (e: string, cb: (...a: unknown[]) => void) => void (handlers[e] ??= []).push(cb),
    emit: () => {},
    connect() {},
    disconnect() {},
  };
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { token: "t", wsUrl: "https://api.x/api/v1/inapp/register" } }),
    }),
  );
  const os = new OnchainSuite("pk_test_abc", { apiBaseUrl: "https://api.x", push: false, ioClient: () => socket, ...options });
  await os.identify({ userId: "u1", userToken: "jwt" });
  return { os, deliver: (n: Notification) => handlers.PUSH.forEach((f) => f(n)) };
}

describe("message links", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each(SAFE)("allows %j", (url) => {
    expect(isSafeLinkUrl(url)).toBe(true);
    expect(isSafeInReactNative(url)).toBe(true);
    if (url) expect(loadServiceWorker().push({ title: "t", url }).data.url).toBe(url);
  });

  it.each(UNSAFE)("refuses %j", (url) => {
    expect(isSafeLinkUrl(url)).toBe(false);
    expect(isSafeInReactNative(url)).toBe(false);
    const shown = loadServiceWorker().push({ title: "t", url, icon: url });
    expect(shown.data.url).toBeUndefined();
    expect(shown.icon).toBeUndefined();
  });

  it("keeps an ordinary notification icon", () => {
    expect(loadServiceWorker().push({ title: "t", icon: "/icon.png" }).icon).toBe("/icon.png");
  });

  it("the toast renders no button for an unsafe link, and an unchanged one otherwise", () => {
    const handlers = { onClick: vi.fn(), onDismiss: vi.fn(), onView: vi.fn() };
    const renderer = createToastRenderer();
    renderer.show(message("java\tscript:void(0)"), handlers);
    expect(document.body.textContent).toContain("Hello");
    expect(document.querySelector("a")).toBeNull();
    renderer.show(message("myapp://offer/1"), handlers);
    expect(document.querySelector("a")!.getAttribute("href")).toBe("myapp://offer/1");
    expect(document.querySelector("a")!.target).toBe("_blank");
    renderer.destroy();
  });

  it("listeners and custom renderers get the message without an unsafe link", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const seen: Notification[] = [];
    let actions: NotificationActions | undefined;
    const { os, deliver } = await connect({
      display: false,
      onNotification: (n, a) => {
        seen.push(n);
        actions = a;
      },
    });
    os.on("notification", (n) => seen.push(n as Notification));

    deliver(message("JavaScript:void(0)"));
    expect(seen.map((n) => [n.title, n.cta])).toEqual([["Hello", undefined], ["Hello", undefined]]);
    actions!.click();
    expect(open).not.toHaveBeenCalled();

    deliver({ ...message("https://x.io"), deliveryId: "d2" });
    expect(seen.at(-1)!.cta).toEqual({ label: "Claim", url: "https://x.io" });
    actions!.click();
    expect(open).toHaveBeenCalledWith("https://x.io", "_blank", "noopener,noreferrer");
  });
});
