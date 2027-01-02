# @onchainsuite/sdk

Dead-simple in-app push notifications for any dApp. Wallet-authenticated,
real-time, and tiny. Built-in toast UI you can fully restyle or render your own.

Also: a server-side client for transactional email, to addresses or wallets.
See [Transactional email (server)](#transactional-email-server).

```ts
import { OnchainSuite } from "@onchainsuite/sdk";

const os = new OnchainSuite("pk_live_yourorg_xxx");
await os.start(); // wallet signs in → notifications start showing
```

That's the whole integration. No framework required — `socket.io-client` is
bundled as a dependency, nothing else to install.

## OS notifications (web push)

The in-app toast only reaches someone while your page is open. Web push reaches
them when the browser is **closed** — including on a phone, through a mobile
browser or a home-screen PWA on iOS 16.4+.

It needs no configuration from you. OnchainSuite holds one platform-wide key.

### 1. Serve the service worker

Copy `node_modules/@onchainsuite/sdk/public/onchainsuite-sw.js` to the **root**
of your site, so it is served at `/onchainsuite-sw.js`.

The path matters: a service worker only controls pages at or below its own URL,
so one served from `/static/sw.js` covers `/static` and nothing else.

Already have a service worker? Do not add a second — import ours into yours:

```js
importScripts("/onchainsuite-sw.js");
```

Two workers at the same scope fight over the same push events, and only one wins.

### 2. Ask, at the right moment

```ts
const client = createClient("pk_live_…", { apiBaseUrl: "https://api.onchainsuite.com" });
await client.start();

// Later — from a button, after the user did something a notification helps with
if (client.pushStatus() === "prompt") {
  const status = await client.enablePush();   // "granted" | "denied" | …
}
```

> **Do not call** **`enablePush()`** **on page load.** A user who taps "Block" is
> **never asked again** — the browser remembers and there is no API to
> re-prompt. A prompt at a moment they have no context for does not cost you a
> retry, it costs you that user permanently.
>
> The moment that works is right after they did something a notification would
> obviously help with — placed an order, opened a position, joined a list.

`pushStatus()` returns `"unsupported" | "denied" | "prompt" | "granted"`. Treat
the first two the same: do not show a "turn on notifications" button, because
pressing it can no longer do anything.

### 3. That is it

`start()` re-registers a browser that has already granted permission, without
prompting. That is not an optimisation — browsers expire push subscriptions
without telling anyone, and re-registering on every load is the only way a
silently-rotated subscription is ever noticed.

To turn it off:

```ts
await client.disablePush();
```

### What arrives, and when

A notification takes exactly one path per recipient:

| <br />                    | <br />                                     |
| ------------------------- | ------------------------------------------ |
| Your page is open         | in-app toast only                          |
| Page closed, push enabled | OS notification                            |
| Neither                   | held, and delivered next time they connect |

Never both — a phone banner about the thing already on screen reads as a bug.

The OS notification carries a **summary** (title, body, link), not the full
content: it renders on a lock screen where anyone holding the phone can read it.
Both carry the same `deliveryId`, and the SDK dedupes on it — so a user who taps
a notification and lands on your page does not see it twice.

## Mobile (React Native)

Native OS notifications on iOS and Android. Same backend, same analytics, same
`deliveryId` dedupe as web.

For in-app messages inside a React Native or Expo app (a provider and hooks,
your own UI), see [`@onchainsuite/react-native`](packages/react-native/README.md).
For a native iOS app in Swift, see [`native/swift`](native/swift/README.md); for a native Android app in Kotlin, [`native/kotlin`](native/kotlin/README.md).

### Why you fetch the token, not us

Getting an APNs or FCM token needs native code, and your app already has an
opinion about how — `expo-notifications`, `@react-native-firebase/messaging`, or
your own bridge. Bundling one would pin your React Native version, force a
linking step, and break web builds of this package for everyone who never wanted
mobile.

So you get the token however you already do, and hand it over:

```ts
import messaging from "@react-native-firebase/messaging";

await client.start(walletAddress);

// YOUR app chooses when to ask — see the warning below
await messaging().requestPermission();
const token = await messaging().getToken();
await client.registerDevice(token, "android");

// Tokens rotate. Re-register when they do:
messaging().onTokenRefresh((t) => client.registerDevice(t, "android"));
```

> **Call** **`registerDevice`** **on every app launch**, not only after the permission
> prompt. Tokens rotate on reinstall and sometimes on OS upgrade, and nothing
> announces it — re-registering is the only way a rotated token is ever noticed.
> Repeat calls upsert; they do not accumulate devices.

> **The permission prompt is yours to time.** A user who declines is **never
> asked again** on either platform. Prompting on first launch is how apps lose
> half their addressable audience permanently.

To stop notifications for one device:

```ts
await client.unregisterDevice(token);
```

### What your customer has to set up

Native push needs a credential from *your* Apple or Google account, uploaded once
in OnchainSuite settings — an APNs `.p8`, or a Firebase service account JSON.
It is verified on upload, so you find out immediately whether it works.

**Web push needs none of this.** If you have a website as well as an app, web
push reaches phones with zero setup — start there.

### Handling a tap

Route the notification's `deliveryId` into your app and the SDK dedupes it
against the in-app render, so a user who taps a notification and lands in your
app does not see the same thing twice.

### Options

```ts
createClient("pk_live_…", {
  push: { serviceWorkerPath: "/onchainsuite-sw.js" },  // default
  // push: false,                                       // disable entirely
});
```

## Install

```bash
npm i @onchainsuite/sdk
```

### No build step (plain HTML, PHP, any server-rendered page)

**One self-contained `<script>`** — `dist/inapp.js` bundles `socket.io-client`, so
there's nothing else to load. Point the tag at a publishable `pk_*` key and it
auto-inits `window.onchainsuite`:

```html
<script src="https://cdn.onchainsuite.com/inapp-0.5.0.js"
        integrity="sha384-QPumIDzujm0jMtwF+BT8e9XwcHfaVGY2V/+Ka7juSanvdASbWNz3rdn0UX2U5YGo"
        crossorigin="anonymous"
        data-key="pk_live_yourorg_xxx"></script>
<script>
  // `window.onchainsuite` is a ready instance — start it once a wallet connects:
  document.querySelector("#connect").onclick = () =>
    window.onchainsuite.start(/* walletAddress?, or omit to auto-detect an injected wallet */);
  window.onchainsuite.on("notification", (n) => console.log(n));
</script>
```

- The URL names one version and its contents never change; `integrity` makes the
  browser refuse the file if they ever did. To upgrade, change the version **and**
  the hash together: each [GitHub Release](https://github.com/Onchain-Suite/sdk/releases)
  after 0.5.0 lists the full tag, or compute the hash with
  `curl -s https://cdn.onchainsuite.com/inapp-<version>.js | openssl dgst -sha384 -binary | openssl base64 -A`
  and put `sha384-` in front.
- `https://cdn.onchainsuite.com/inapp.js` always serves the newest stable release.
  Do not put an `integrity` hash on it: the next release would stop it loading.
- Loading the tag with `async` or `defer`? Add the `data-onchainsuite` attribute so
  the SDK can find its own tag.
- `data-key` is a **publishable** `pk_live_…` / `pk_test_…` key — **never** the
  `sk_*` secret key (that's server-side only).
- Optional: `data-track` to count visits (see **Website visits**);
  `data-api="https://api.onchainsuite.com"` to override the endpoint;
  `data-autostart` to begin the wallet handshake on load.
- The same file also exposes the class, so you can construct it yourself instead:
  `const os = new OnchainSuite("pk_live_…")`.

_(PHP/any backend: render the tag above for the browser render, and use the plain
REST API — `sk_*` Bearer — for server-side sends. The SDK is browser-only.)_

**ESM from a CDN**, if you prefer modules (load `socket.io-client` first so the SDK
finds `window.io`):

```html
<script src="https://cdn.socket.io/4.8.3/socket.io.min.js"
        integrity="sha384-kzavj5fiMwLKzzD1f8S7TeoVIEi7uKHvbTA3ueZkrzYq75pNQUiUi6Dy98Q3fxb0"
        crossorigin="anonymous"></script>
<script type="module">
  import { OnchainSuite } from "https://esm.sh/@onchainsuite/sdk@0.5.0";
  const os = new OnchainSuite("pk_live_yourorg_xxx", {
    apiBaseUrl: "https://api.onchainsuite.com",
  });
  await os.start();
</script>
```

## Usage

### 1. Simplest (uses the connected wallet)

```ts
const os = new OnchainSuite("pk_live_...", {
  apiBaseUrl: "https://api.onchainsuite.com",
});
await os.start(); // discovers a browser-extension wallet and prompts it to sign
```

The zero-config path auto-detects **injected** wallets: EVM via EIP-6963
(MetaMask, Rabby, Coinbase, Brave, Zerion, Frame — it picks the wallet that
holds your address, or the one already connected, rather than guessing
`window.ethereum`), then Solana (Phantom, Solflare, Backpack, Glow). Pass an
address to `start(address)` to skip discovery.

### 2. Bring your own signer (wagmi / WalletConnect / Privy / Dynamic / Solana adapter)

`signMessage` is the universal path — it works for **every** wallet, including
ones that don't inject (WalletConnect, Privy, Dynamic, Coinbase Wallet SDK,
smart/AA wallets, Solana wallet-adapter). Your connector signs; the SDK never
touches the wallet.

```ts
const os = new OnchainSuite("pk_live_...", {
  apiBaseUrl: "https://api.onchainsuite.com",
  signMessage: async (message) => signMessageAsync({ message }), // your wallet lib
});
await os.start(walletAddress);
```

### 3. React

```tsx
useEffect(() => {
  const os = new OnchainSuite("pk_live_...", {
    apiBaseUrl: "https://api.onchainsuite.com",
  });
  os.start();
  return () => os.stop();
}, []);
```

## Users without wallets (web2 apps)

Address a logged-in user by **your own user ID**. Your server proves who the
user is by signing a short-lived token; OnchainSuite stores only a keyed hash
of the ID.

**1. Create the user signing secret** under Settings › In-app › Users without
wallets (one per environment, `uis_live_…` / `uis_test_…`). Keep it on your
server, next to your secret API key.

**2. Sign a token at login** (server):

```ts
import { createUserToken } from "@onchainsuite/sdk/server";

const userToken = await createUserToken(user.id, process.env.ONCHAINSUITE_USER_SIGNING_SECRET!);
// HS256 JWT, sub = user.id, 1 hour by default ({ expiresIn } up to 30 days)
```

Any JWT library works too: HS256, `sub` = the user ID, `exp` required.

**3. Identify in the page**, and reset on logout:

```ts
const os = new OnchainSuite("pk_live_xxx");
await os.identify({ userId: user.id, userToken });
// on logout: turns off this browser's OS notifications for the user too
await os.reset();
```

**4. Optional: events and traits from your server**, so segments and journeys
can target the user:

```ts
import { OnchainSuiteServer } from "@onchainsuite/sdk/server";
const onchainsuite = new OnchainSuiteServer(); // ONCHAINSUITE_API_KEY

await onchainsuite.inapp.track(user.id, "plan_upgraded", { traits: { plan: "pro" } });
await onchainsuite.inapp.setTraits(user.id, { country: "NG", trial: null }); // null removes
await onchainsuite.inapp.setSubscription(user.id, false); // the user opted out
await onchainsuite.inapp.push({ userId: user.id, title: "Welcome", body: "Glad you are here." });
await onchainsuite.inapp.eraseUser(user.id); // GDPR / CCPA: everything, cannot be undone
```

Traits and payloads must not carry personal data: email, phone, name and
address fields (and email or phone values) are refused with
`PERSONAL_IDENTIFIER_REJECTED`. An `sk_test_` key validates every call and
writes nothing.

The same server calls (tokens, events, traits, push, webhook verification) ship
for Python, Go, PHP, Ruby, Rust and Kotlin/Java in [`sdks/`](sdks/README.md).

## Website visits

See who visits your site, where they come from and what they do, in Analytics.
Off until you turn it on:

```ts
const os = new OnchainSuite("pk_live_...", {
  apiBaseUrl: "https://api.onchainsuite.com",
  tracking: true,
});

os.track("quote_viewed");        // a named event
os.walletConnected(address);     // only if you don't call start()
```

With the script tag, add `data-track`. Your site must be listed under
**Integrations** for the key you use; a `pk_test_` key checks everything and
stores nothing.

Report what happens with the wallet, and the Web3 page fills in. The SDK never
reads or wraps the wallet: it counts only what you tell it.

```ts
os.walletConnected(address, { app: connector.name, chain: chainId }); // again when the chain changes
os.walletDisconnected();
os.trackSignature({ status: "signed" });          // or "rejected"
os.trackTransaction({
  status: "confirmed",                            // or "reverted", "rejected"
  method: "swapExactTokensForTokens",
  contract: "0x1f98…",                            // sent only with `method`, so a transfer never names a person
});
```

Report each transaction once, when you know how it ended.

If you need your visitor's agreement first, leave `tracking` out and call
`os.startTracking()` once they agree. `os.stopTracking()` stops and removes the
ids from their browser.

- **Counted:** page views (single-page apps too, and `/#/routes`), your events,
  wallet connects, and page speed (LCP, INP, CLS, FCP, TTFB). A visit ends after
  30 minutes without activity, or when the person returns through a new campaign.
- **Where they came from:** the referring site, UTM tags, and which ad network
  sent them. Not the ad click id.
- **Which message they clicked:** OnchainSuite adds a one-time `os_click` id to
  links in your messages that lead to a website you registered. Keep it if your
  site redirects. Several page loads of one click stay one visit.
- **Never sent:** query strings, page titles or form contents. Don't put a
  person's details in an event name.
- **Kept in the browser:** two random ids in `localStorage`
  (`onchainsuite.visitor`, `onchainsuite.visit`).
- Browsers that send Global Privacy Control are not tracked.

## Send a notification (from your backend)

Sending is a server-to-server call authenticated with your **secret** key
(`sk_*`) — never expose it in the browser. One `POST`:

```ts
// Node / any backend
await fetch("https://api.onchainsuite.com/api/v1/inapp/push", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: "Bearer sk_live_xxx",
  },
  body: JSON.stringify({
    walletAddress: "0xabc...",
    title: "GM 👋",
    body: "Your rewards are ready to claim.",
    ctaLabel: "Claim",
    ctaUrl: "https://app.myprotocol.xyz/rewards",
  }),
});
```

The recipient's dApp (running the SDK from **Usage** above) receives it in real
time — or on next connect if they're offline.

`ctaUrl` can be a web link, a relative path (`/rewards`) or an app deep link
(`myapp://rewards`). A `javascript:`, `data:`, `vbscript:`, `file:` or `blob:`
link is refused: the message still shows, without its button.

## Transactional email (server)

`@onchainsuite/sdk/server` is a server-side client for the Email API: receipts,
sign-in links, alerts, sent from your own verified domain, to an email address
or to a wallet. It authenticates with a **secret** key, so it is a separate
entry point that the browser build never imports. Node 18+ (or Deno, Bun, an
edge runtime: anything with `fetch`). No extra dependencies.

```ts
import { OnchainSuiteServer } from "@onchainsuite/sdk/server";

const onchain = new OnchainSuiteServer(process.env.ONCHAINSUITE_API_KEY); // sk_live_… / sk_test_…

const { id } = await onchain.emails.send(
  {
    from: "Acme <receipts@acme.xyz>",
    to: "ada@example.com",
    subject: "Your receipt",
    html: "<p>Thanks for your order.</p>",
    tags: [{ name: "kind", value: "receipt" }],
  },
  { idempotencyKey: `receipt-${order.id}` },
);
```

`new OnchainSuiteServer()` with no argument reads `ONCHAINSUITE_API_KEY`. A
`sk_test_` key runs every check and stores the email but sends nothing; the
recipients move straight to `delivered`, and the webhooks fire with
`environment: "test"`. Constructing the client with an `sk_live_` key in a
browser throws: anyone who opens the page could read the key and send mail as you.

From a terminal or an AI agent, the same API is available as
[`@onchainsuite/cli`](packages/cli/README.md) (the `onchainsuite` command) and
[`@onchainsuite/mcp`](packages/mcp/README.md) (an MCP server for Claude Code,
Claude Desktop, Cursor and other clients). Both live in this repo and are
built on this client.

### Send later

```ts
const { id } = await onchain.emails.send({
  from: "Acme <hello@acme.xyz>",
  to: "ada@example.com",
  subject: "Your trial ends tomorrow",
  text: "…",
  scheduled_at: new Date(Date.now() + 24 * 3600_000), // or "2026-11-25T09:30:00Z"
});

await onchain.emails.reschedule(id, { scheduled_at: "2026-11-25T12:00:00Z" }); // alias of update()
await onchain.emails.cancel(id); // nothing is sent
```

Up to 72 hours ahead. A string must carry an offset (`Z` or `+01:00`); a
local time with no offset is refused rather than guessed. Once an email has
been released for sending, `update` and `cancel` fail with
`EMAIL_NOT_SCHEDULED`.

### Send to a wallet

```ts
await onchain.emails.send({
  from: "Acme <alerts@acme.xyz>",
  to: "0x4b2f…c91a", // EVM (any casing) or a Solana address
  subject: "Your position is close to liquidation",
  text: "…",
});
```

The email goes to the address that wallet's owner shared with your workspace.
You never see that address: `get`, `list` and webhooks show the wallet. A
wallet must be the only recipient (a Cc would expose its address), so to reach
several wallets use `batch`. If the owner has not shared an email, the send
fails with `RECIPIENT_NOT_RESOLVABLE` and nothing is stored. ENS (`vitalik.eth`)
and SNS (`toly.sol`) names work the same way: the API resolves the name to its
wallet when you send. Other name services fail with
`RECIPIENT_TYPE_NOT_SUPPORTED_YET`.

### Templates

Store a template once, publish it, and send by alias. A template has an
editable **draft** and immutable **published versions**; sends use the latest
published version unless they pin one, so editing the draft never changes mail
already going out.

```ts
await onchain.templates.create({
  name: "Welcome",
  alias: "welcome",
  subject: "Welcome to Acme, {{ name }}",
  html: "<p>Hi {{ name }}, your plan is {{ plan }}.</p>",
  text: "Hi {{ name }}, your plan is {{ plan }}.",
  variables: [{ name: "name", required: true }, { name: "plan", default: "free" }],
});

// Render the DRAFT without sending: subject, html, text, plus missing/unknown variables and warnings.
// Pass { version: n } to render a published version instead.
const preview = await onchain.templates.validate("welcome", { variables: { name: "Ada" } });

await onchain.templates.publish("welcome"); // → { version: 1, published_at, … }

await onchain.emails.send(
  {
    from: "Acme <hello@acme.xyz>",
    to: "ada@example.com",
    template: { id: "welcome", variables: { name: "Ada", plan: "pro" } }, // version?: pin one
  },
  { idempotencyKey: `welcome-${user.id}` },
);
```

`{{ variable }}` values are HTML-escaped (`{{ x | raw }}` opts out for one
tag). A variable is either `required` or has a `default`, not both; names are
`[A-Za-z_][A-Za-z0-9_]{0,63}`. The client checks both before the request.

Sending fails with `TEMPLATE_NOT_PUBLISHED` before the first publish,
`TEMPLATE_VARIABLE_MISSING` (`details.missing`) when a required variable is
absent, and `TEMPLATE_NOT_FOUND` for an unknown or archived template or an
unknown `version` (`details.version`). A `subject` passed with `template`
replaces the template's; `html`/`text` next to a template are refused.
`get` and `list` show `template_id` (the id, even if you sent by alias) and
`template_version` on every email.

Publishing an unchanged draft returns the latest version instead of minting a
new one, so `publish` is safe to repeat: the client retries it on a 5xx and on
`TEMPLATE_PUBLISH_CONFLICT` (two publishes raced). `create` fails with
`TEMPLATE_ALIAS_TAKEN` when another live template has the alias.

Also: `templates.list({ q, limit, cursor })`, `templates.listAll()`,
`templates.get(idOrAlias)`, `templates.update(idOrAlias, draft)` (`alias: null`
removes the alias, `html: null` / `text: null` clear a body),
`templates.versions(idOrAlias, { limit, cursor })` (one page, newest first),
`templates.versionsAll(idOrAlias)`, `templates.version(idOrAlias, n)` and
`templates.archive(idOrAlias)` (→ `{ id, archived_at }`; the alias becomes
free). Every id parameter takes the alias too. A `send_only` or `read_only`
key can read and validate templates but not change them.

Sending a test of a template to a teammate (`POST /emails/templates/:id/test`)
is a dashboard-only action; no API key can call it, so it is not in this
client.

### One-time codes

```ts
const code = generateCode(); // yours: you create and verify it, we deliver it
await onchain.emails.sendOtp(
  {
    from: "Acme <security@acme.xyz>",
    to: "ada@example.com",
    code, // 4–10 letters or digits; digits recommended
    brand: "Acme",
    expires_in_minutes: 10,
    purpose: "sign_in", // sign_up | verify_email | reset_password | confirm_action
  },
  { idempotencyKey: `login-${attempt.id}` },
);
```

The API lays the email out the way Gmail looks for when it offers its "Copy
code" card: `Your Acme verification code is 794884` in the subject, the code
once in the body on its own line, a clear expiry line, and no other code-like
numbers. Gmail's detection is its own and undocumented, so the card cannot be
guaranteed, only made likely. Pass `link` for a magic link, or
`template: { id, version?, variables }` to use your own design: the API
injects `code`, `brand`, `purpose`, `expires_in_minutes`, `expires_at` and
`link` (they win over yours), and `templates.validate` warns when the template
breaks a detection rule. OTP bodies (and the subject, which holds the code)
are deleted after 24 hours.

`sendOtp` checks the API's rules before the request and throws a `TypeError`
naming the field:

- `to` is exactly one recipient (an email, a wallet or an ENS/SNS name);
- `expires_in_minutes` is a whole number from 1 to 1440;
- `brand` is at most 60 characters, one line, no `<` `>`, and has no run of 4
  or more digits (it would read as a second code);
- `link` is `https://` and does not contain the code;
- `locale` is `en` or `en-XX`;
- `reply_to` and up to 8 `tags` are allowed (`kind` and `purpose` are set by
  the API); `subject`, `html`, `text`, `headers` and `scheduled_at` are not,
  because a code is sent now in the built-in layout or your template.

### Attachments

```ts
import { attachmentFromFile, attachmentFromBytes, attachmentFromUrl } from "@onchainsuite/sdk/server";

await onchain.emails.send({
  from: "Acme <billing@acme.xyz>",
  to: "ada@example.com",
  subject: "Invoice 1042",
  html: '<p>Attached.</p><img src="cid:logo">',
  attachments: [
    await attachmentFromFile("./invoice-1042.pdf"), // read + base64, type inferred
    await attachmentFromFile("./logo.png", { content_id: "logo" }), // inline as cid:logo
    attachmentFromBytes("report.csv", csvBytes),
    attachmentFromUrl("https://cdn.acme.xyz/terms.pdf"), // the API fetches it
  ],
});
```

Limits, checked by the client before upload and again by the API:

- per email: at most 10 files and 10 MB after decoding;
- per request (a whole `batch`): at most 10 files by `path` and 20 MB in all;
- `filename`: at most 255 characters, no `/`, `\`, `"` or control characters;
- executables and scripts (`.exe .bat .cmd .scr .js .vbs .jar .msi .com .ps1`,
  trailing dots and spaces ignored) are refused: `AttachmentTypeBlockedError`.

A `path` is fetched by the API: `https` on a public address, no redirects
(give the final URL), 5 s, 10 MB. A fetch that fails rejects with
`AttachmentFetchFailedError`, whose `details.reason` is `blocked_address`,
`dns_failed`, `timeout`, `too_large`, `http_status`, `redirect` or
`connection_failed`. Too much in total is `AttachmentsTooLargeError`
(`details.bytes`, `details.limit`). `get` lists attachment metadata
(`filename`, `size`, `content_type`, and `content_id` for an inline part),
never the content.

### Retention settings

```ts
await onchain.settings.get(); // { body_retention_days: 30, log_retention_days: 365 }
await onchain.settings.update({ body_retention_days: 7 }); // 1–30; log_retention_days 30–365
```

After `body_retention_days` the sealed body and attachments are deleted and
`get` shows `body_purged: true`; after `log_retention_days` the email itself
goes. One-time-code bodies always go after 24 hours. `get` needs a
`read_write` or `read_only` key, `update` a `read_write` key. On an API
without these routes yet both reject with `NotFoundError`.

### Batch, look up, list

```ts
const ids = await onchain.emails.batch(
  wallets.map((w) => ({ from: "Acme <alerts@acme.xyz>", to: w, subject: "GM", text: "…" })),
  { idempotencyKey: `drop-${dropId}` },
); // 1–100 emails, all accepted or none; ids in request order

const email = await onchain.emails.get(id);
email.status; // "queued" | "scheduled" | "sent" | "delivered" | "partially_failed" | "failed" | …
email.recipients; // per-recipient status
email.events; // sent / delivered / bounced / …, oldest first

// One page
const page = await onchain.emails.list({ status: "failed", limit: 50 });
page.data; page.has_more; page.next_cursor; // pass next_cursor back as `cursor`

// Or every match, fetching pages as you go
for await (const e of onchain.emails.listAll({
  environment: "live",
  created_after: new Date(Date.now() - 7 * 86400_000),
  wallet: "0x4b2f…c91a",
})) {
  console.log(e.id, e.status);
}
```

`list` filters: `limit`, `cursor`, `status`, `environment`, `created_after`,
`created_before` (ISO string or `Date`), `tag`, `wallet`.

### Errors

Every failure rejects with an `OnchainSuiteError`:

```ts
import { OnchainSuiteError } from "@onchainsuite/sdk/server";

try {
  await onchain.emails.send(email);
} catch (err) {
  if (err instanceof OnchainSuiteError) {
    err.code;       // "DOMAIN_NOT_VERIFIED", "RATE_LIMITED", "VALIDATION_FAILED", …
    err.status;     // HTTP status (0 = no response: NETWORK_ERROR / TIMEOUT)
    err.details;    // e.g. { field: "subject" }, { index: 3 } in a batch
    err.retryAfter; // seconds, on a 429
    err.requestId;  // quote this to support
  }
}
```

Branch on `code`, never on `message`. The full list of codes is in the Email
API reference.

Each code also has its own class, so `instanceof` works:

```ts
import {
  RateLimitedError,
  TemplateVariableMissingError,
  DomainNotVerifiedError,
} from "@onchainsuite/sdk/server";

try {
  await onchain.emails.send(email);
} catch (err) {
  if (err instanceof TemplateVariableMissingError) console.log(err.details); // { missing: ["name"] }
  else if (err instanceof RateLimitedError) await sleep(err.retryAfter! * 1000);
  else throw err;
}
```

All of them extend `OnchainSuiteError`. A code newer than your SDK arrives as a
plain `OnchainSuiteError` with that `code`. `ERROR_CLASSES` maps every known
code to its class.

### Retries, and why a POST is not retried by default

The client retries up to `maxRetries` times (default 2) with exponential
backoff, waiting `Retry-After` when the API gives one. What it retries depends
on whether repeating the request could send the email twice:

- **429** is always retried. The API rate-limits before it stores anything,
  so a refused request left nothing behind.
- **5xx (503 included), a timeout or a dropped connection** is ambiguous: the API may have
  stored and queued the email and then failed to answer. Repeating that
  `POST` would send it again. So these are retried for `get`, `list` and
  `update`, `templates.validate` (which sends nothing), `templates.publish`
  (an unchanged draft returns the same version), and for
  `send`/`batch`/`sendOtp` **only when you pass an `idempotencyKey`**.
  `503 SEND_UNAVAILABLE` is in this group on purpose: it means "stored but not
  queued", and the API's re-dispatcher can still send that stored email, so
  repeating the POST without a key could deliver it twice.
  With a key, a repeat is safe: the API answers with the original id and
  sends nothing new.

So pass an `idempotencyKey` on every send that matters, derived from your own
record (`receipt-${order.id}`), never from a random value made per attempt.
That makes your own retries (a job queue re-running a handler) safe too.

A `Retry-After` longer than `maxRetryDelayMs` (default 60 s), such as
`DAILY_LIMIT_EXCEEDED`, which resets at 00:00 UTC, is not slept on: you get
the error with `retryAfter` set and decide what to do.

| Option            | Default                                 |                                       |
| ----------------- | --------------------------------------- | ------------------------------------- |
| `baseUrl`         | `https://api.onchainsuite.com/api/v1`   |                                       |
| `maxRetries`      | `2`                                     | `0` turns retrying off.               |
| `maxRetryDelayMs` | `60000`                                 | Longest single wait.                  |
| `timeoutMs`       | `30000`                                 | Per attempt.                          |
| `fetch`           | global `fetch`                          | Custom transport (tests, proxies).    |

### Verify webhooks

Subscribe an endpoint to the `email.*` topics (`email.sent`,
`email.delivered`, `email.delivery_delayed`, `email.bounced`,
`email.complained`, `email.failed`, `email.suppressed`) in **Settings →
Integrations**, then verify each delivery against its **raw** body before
you trust it:

```ts
import express from "express";
import { verifyWebhook, WebhookVerificationError } from "@onchainsuite/sdk/server";

app.post(
  "/webhooks/onchainsuite",
  express.raw({ type: "application/json" }), // the raw bytes, not parsed JSON
  async (req, res) => {
    let event;
    try {
      event = await verifyWebhook(req.body, req.headers, process.env.ONCHAINSUITE_WEBHOOK_SECRET!);
    } catch (err) {
      if (err instanceof WebhookVerificationError) return res.sendStatus(400);
      throw err;
    }
    if (event.type === "email.bounced" && event.data.bounce?.type === "hard") {
      await markUndeliverable(event.data.to);
    }
    res.sendStatus(200); // answer quickly; do slow work after
  },
);
```

In a Fetch-style handler (Next.js route, Hono, Workers):
`await verifyWebhook(await req.text(), req.headers, secret)`.

`verifyWebhook` checks `X-OnChain-Signature` (`t=<unix seconds>,v1=<hex>`,
HMAC-SHA256 of `"<t>.<raw body>"` with the endpoint secret) using a
constant-time comparison, rejects a timestamp more than 5 minutes from now
(`{ toleranceSeconds }` to change it), and returns the parsed event. Parse
first and re-serialise, and the bytes no longer match. Deliveries are retried
on a non-2xx and can repeat, so dedupe on `email_id` + `recipient_id` + `type`.

## Bind a wallet to an email (identity)

`@onchainsuite/sdk/identity` links a wallet to a verified email, so mail you
send "to a wallet" reaches its owner. It has its own entry point, so in-app
users don't ship it.

```ts
import { IdentityClient } from "@onchainsuite/sdk/identity";

const id = new IdentityClient("pk_live_...", {
  apiBaseUrl: "https://api.onchainsuite.com",
  organizationId: "org_...", // only needed with `prove`
});

await id.requestEmailCode({ walletAddress, email });
// …the user types the code from their inbox…
await id.bindEmail({
  walletAddress,
  email,
  otp,
  signMessage: (message, wallet) => signer.signMessage(message), // one wallet prompt
  prove, // optional: your Semaphore generateProof wrapper, if your org requires proofs
});
```

The server accepts a bind only when three proofs agree on the same wallet and
address:

- **The wallet signs the bind**, over
  `Bind <channel> channel <valueHash> for wallet <address> to identity <commitment>`.
  The value hash is in the message, so the signature can't be reused to bind a
  different address. `bindEmail` builds this message for you;
  `identityBindMessage` and `computeValueHash` are exported if you sign
  elsewhere.
- **The email code** works only for the address it was sent to, once, within
  10 minutes and 5 attempts.
- **A Semaphore membership proof**, when your org requires one (the server
  default). This package doesn't bundle the circuits: pass `prove`, which
  receives the exact `message` and `scope` to give `generateProof`.

The wallet must be registered first (`POST /identity/register`). Errors
throw `IdentityError`, whose `code` is the server's error, e.g.
`OTP_DESTINATION_MISMATCH` or `SIGNATURE_MISMATCH`.

## Make it yours — display is fully flexible

Everything about the built-in UI is overridable. Change timing, position, colors,
or opt out entirely.

```ts
new OnchainSuite("pk_live_...", {
  display: {
    position: "top-right",      // bottom-right | bottom-left | top-right | top-left
    accent: "#00e0b8",          // CTA / accent color
    background: "#0b0d12",
    foreground: "#ffffff",
    duration: 12000,            // ms on screen; 0 = sticky until dismissed
    maxVisible: 4,
    cardStyle: { borderRadius: "20px" }, // any CSS on the card
  },
});
```

Per-notification display time — pass a function:

```ts
new OnchainSuite("pk_live_...", {
  display: {
    duration: (n) => (n.cta ? 0 : 6000), // CTAs stay sticky, others auto-hide
  },
});
```

Render it 100% yourself (your own toast/modal/banner) — return `false` to skip the
built-in UI. Analytics still work via the provided actions:

```ts
new OnchainSuite("pk_live_...", {
  display: false, // turn the built-in UI off
  onNotification: (n, actions) => {
    myUI.toast({
      title: n.title,
      body: n.body,
      cta: n.cta,
      onShow: () => actions.report("viewed"),
      onClick: () => actions.click(), // reports "clicked" + opens the CTA url
      onClose: () => actions.dismiss(),
    });
  },
});
```

## API

### `new OnchainSuite(publishableKey, options?)`

`publishableKey` — `pk_live_*` / `pk_test_*` from **Dashboard → Integrations →
In-App**.

| Option           | Type                               | Default           | Notes                                               |
| ---------------- | ---------------------------------- | ----------------- | --------------------------------------------------- |
| `apiBaseUrl`     | `string`                           | same-origin       | API host, no `/api/v1`.                             |
| `signMessage`    | `(msg, wallet) => Promise<string>` | injected wallet   | Custom signer — the universal path (WalletConnect / Privy / Dynamic / Solana adapter). |
| `provider`       | EIP-1193                           | EIP-6963 / `window.ethereum` | Force a specific EVM provider; else auto-discovered. |
| `display`        | `DisplayOptions \| false`          | enabled           | `false` = headless. See table below.                |
| `onNotification` | `(n, actions) => boolean \| void`  | —                 | Custom handler; return `false` to skip built-in UI. |
| `ioClient`       | `io` factory                       | auto              | Provide socket.io-client's `io` explicitly.         |
| `tracking`       | `boolean`                          | `false`           | Count visits to this site. See **Website visits**.  |
| `debug`          | `boolean`                          | `false`           | Verbose logging.                                    |

`DisplayOptions`: `position`, `accent`, `background`, `foreground`,
`duration` (`number | (n) => number`, `0` = sticky), `maxVisible`, `zIndex`,
`cardStyle`.

### Methods

- `start(walletAddress?) → Promise<void>` — auth + start receiving.
- `identify({ userId, userToken }) → Promise<void>` — sign in a user without a wallet (see **Users without wallets**).
- `reset() → Promise<void>` — log out: turn off OS notifications for this browser, disconnect, forget the user.
- `stop()` — disconnect + clear toasts.
- `on(event, cb) → unsubscribe` — `"notification" | "connected" | "disconnected" | "error" | "session_ended"`.
- `startTracking()` / `stopTracking()` — start or stop counting visits (see **Website visits**).
- `track(event)` — record a named event in this visit.
- `walletConnected(address, { app, chain }?)` / `walletDisconnected()` — record a wallet connect or disconnect.
- `trackSignature({ status })` / `trackTransaction({ status, chain?, app?, contract?, method? })` — record how a signature or transaction ended.
- `walletConnected(address)` — record a wallet connect. `start()` does it for you.
- `report(notification, type)` — `"delivered" | "viewed" | "dismissed" | "clicked"`.

#### How long a sign-in lasts

The SDK renews its session by itself, so an open page stays signed in without asking again. Each session token lasts an hour, and one sign-in can be renewed for up to 7 days. After that, or if the session is ended on the server, you get `session_ended`. Sign the person in again when it suits your page:

```ts
os.on("session_ended", async () => {
  await os.start();                                  // a wallet: asks for a signature
  // or: await os.identify({ userId, userToken });   // a fresh userToken from your server
});
```

`reset()` and `stop()` end the session on the server too.

### Notification shape

```ts
interface Notification {
  deliveryId: string;
  campaignRunId: string;
  walletAddress: string;
  title: string;
  body: string;
  cta?: { label: string; url: string };
  createdAt: string;
  expiresAt: string;
}
```

## How it works & security

1. `POST /api/v1/inapp/challenge` (publishable-key auth) → a message to sign.
2. Wallet signs (EIP-191); `POST /api/v1/inapp/verify` → short-lived session JWT +
   WebSocket URL.
3. Socket.IO connects to `/api/v1/inapp/register` with the token, auto-reconnects,
   and replays notifications missed while offline.
4. Each notification is reported `delivered`, then rendered (or handed to
   `onNotification`), then `viewed/clicked/dismissed` from the UI.

Security notes:

- **No secrets in the browser.** Only the *publishable* key ships to the client;
  it's scoped by **allow-listed origins** (Dashboard → Integrations → In-App →
  Origins). Wrong origin → `401`.
- **Wallet ownership is proven** by an EIP-191 signature over a single-use,
  5-minute nonce; the challenge/verify endpoints are rate-limited server-side.
- **XSS-safe rendering** — content is set via `textContent`, never `innerHTML`.

## Docs

- Runnable demo: [`example/index.html`](./example/index.html).

