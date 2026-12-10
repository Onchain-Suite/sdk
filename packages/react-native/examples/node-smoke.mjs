#!/usr/bin/env node
/**
 * Live smoke test for @onchainsuite/react-native's store, run in plain Node.
 *
 * No React Native here: this drives the same framework-agnostic store the hooks
 * use, over the real core client, against a real API. It signs a user token,
 * identifies a fresh random user, waits for the live connection, pushes one
 * message to that user with the server SDK, checks the message reaches the
 * store, dismisses it, then erases the user.
 *
 * Build first (from the repo root): `npm run build`
 *
 * Environment (all required):
 *   ONCHAINSUITE_PUBLISHABLE_KEY      pk_live_… / pk_test_…
 *   ONCHAINSUITE_API_BASE             API host, no /api/v1 (e.g. https://staging-api.example.com)
 *   ONCHAINSUITE_USER_SIGNING_SECRET  uis_live_… / uis_test_…
 *   ONCHAINSUITE_API_KEY              sk_live_… secret key, to push and erase
 *                                     (an sk_test_ key writes nothing, so nothing arrives)
 *   E2E_ORIGIN                        sent as the Origin header, e.g. app://com.example.app
 *
 *   node packages/react-native/examples/node-smoke.mjs
 *
 * Exits 0 on success, 1 on a failed check, 2 on missing configuration.
 * Secrets are never printed.
 */
import { randomUUID } from "node:crypto";

const REQUIRED = [
  "ONCHAINSUITE_PUBLISHABLE_KEY",
  "ONCHAINSUITE_API_BASE",
  "ONCHAINSUITE_USER_SIGNING_SECRET",
  "ONCHAINSUITE_API_KEY",
  "E2E_ORIGIN",
];
const missing = REQUIRED.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing environment: ${missing.join(", ")}`);
  process.exit(2);
}

const env = process.env;
const apiBase = env.ONCHAINSUITE_API_BASE.replace(/\/+$/, "").replace(
  /\/api\/v1$/,
  "",
);
const origin = env.E2E_ORIGIN;

/** Prefer an installed @onchainsuite/sdk; fall back to this repo's build. */
async function load(spec, repoPath) {
  try {
    return await import(spec);
  } catch {
    return import(new URL(repoPath, import.meta.url).href);
  }
}
const { OnchainSuite } = await load(
  "@onchainsuite/sdk",
  "../../../dist/index.js",
);
const { OnchainSuiteServer, createUserToken } = await load(
  "@onchainsuite/sdk/server",
  "../../../dist/server/index.js",
);
const { createInAppStore } = await import(
  new URL("../dist/store.js", import.meta.url).href
);

// A native app's HTTP calls carry its Origin too (React Native's fetch may set
// it; a browser's may not). Add it to calls to the API that lack one, so the
// HTTP half of the session looks like the app, not an anonymous script.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const url = typeof input === "string" ? input : (input?.url ?? String(input));
  if (!url.startsWith(apiBase)) return realFetch(input, init);
  const headers = new Headers(init.headers ?? {});
  if (!headers.has("origin")) headers.set("origin", origin);
  return realFetch(input, { ...init, headers });
};

const step = (msg) => console.log(`- ${msg}`);

/** Resolve when `check(state)` is true, or reject after `ms`. */
function waitFor(store, check, ms, what) {
  return new Promise((resolve, reject) => {
    if (check(store.getSnapshot())) return resolve(store.getSnapshot());
    const timer = setTimeout(() => {
      off();
      const s = store.getSnapshot();
      reject(
        new Error(
          `Timed out after ${ms}ms waiting for ${what} (status=${s.status}, messages=${s.messages.length}${
            s.error ? `, error=${s.error.message}` : ""
          })`,
        ),
      );
    }, ms);
    const off = store.subscribe(() => {
      const s = store.getSnapshot();
      if (check(s)) {
        clearTimeout(timer);
        off();
        resolve(s);
      }
    });
  });
}

const userId = `rn-smoke-${randomUUID()}`;
const server = new OnchainSuiteServer(env.ONCHAINSUITE_API_KEY, {
  baseUrl: `${apiBase}/api/v1`,
});
const client = new OnchainSuite(env.ONCHAINSUITE_PUBLISHABLE_KEY, {
  apiBaseUrl: apiBase,
  display: false,
  push: false,
  extraHeaders: { Origin: origin },
});
const reported = [];
const realReport = client.report.bind(client);
client.report = (n, type) => {
  reported.push(type);
  realReport(n, type);
};
const store = createInAppStore(client);

let failed = false;
let identified = false;
try {
  step(`API ${apiBase}, origin ${origin}, user ${userId}`);

  const userToken = await createUserToken(
    userId,
    env.ONCHAINSUITE_USER_SIGNING_SECRET,
    {
      expiresIn: 600,
    },
  );
  step("signed a user token");

  identified = true; // identify creates the user server-side: erase it whatever happens next
  await store.identify({ userId, userToken });
  await waitFor(
    store,
    (s) => s.status === "connected",
    15_000,
    "the live connection",
  );
  step("connected");

  const title = `RN smoke ${new Date().toISOString()}`;
  await server.inapp.push({
    userId,
    title,
    body: "Sent by packages/react-native/examples/node-smoke.mjs",
    ctaLabel: "Open",
    ctaUrl: "https://example.com/rn-smoke",
  });
  step("pushed a message with the server SDK");

  const state = await waitFor(
    store,
    (s) => s.messages.some((m) => m.title === title),
    20_000,
    "the pushed message",
  );
  const message = state.messages.find((m) => m.title === title);
  step(`received deliveryId ${message.deliveryId}`);
  if (message.cta?.url !== "https://example.com/rn-smoke") {
    throw new Error(
      `CTA url did not round-trip: ${JSON.stringify(message.cta)}`,
    );
  }

  store.markViewed(message.deliveryId);
  store.markViewed(message.deliveryId);
  store.dismiss(message.deliveryId);
  if (
    store
      .getSnapshot()
      .messages.some((m) => m.deliveryId === message.deliveryId)
  ) {
    throw new Error("dismiss() did not remove the message");
  }
  const expected = ["delivered", "viewed", "dismissed"];
  if (JSON.stringify(reported) !== JSON.stringify(expected)) {
    throw new Error(
      `reported ${JSON.stringify(reported)}, expected ${JSON.stringify(expected)}`,
    );
  }
  step("viewed once and dismissed");
  console.log("PASS");
} catch (err) {
  failed = true;
  console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await store
    .reset()
    .catch((err) => console.error(`reset failed: ${err.message}`));
  store.destroy();
  if (identified) {
    await server.inapp
      .eraseUser(userId)
      .then(() => step("erased the user"))
      .catch((err) => {
        failed = true;
        console.error(`eraseUser failed: ${err.message}`);
      });
  }
}
process.exit(failed ? 1 : 0);
