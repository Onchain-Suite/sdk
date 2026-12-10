# @onchainsuite/mcp

An [MCP](https://modelcontextprotocol.io) server (stdio) for the OnchainSuite
transactional Email API. An agent can send email and one-time codes, read the
email log, and write, preview and publish templates. It is a thin layer over
[`@onchainsuite/sdk/server`](../../README.md#transactional-email-server).

Node 18.17+.

## The key

The server reads its key from **`ONCHAINSUITE_API_KEY`** and nothing else.

- **Start with `sk_test_…`.** Every check runs and the email is logged, but
  nothing is delivered. The send tools tell the model which kind of key they
  hold.
- **For real use, give the agent a `send_only` key.** It can send, and read
  and cancel the emails it sent itself, and every other API in the product
  refuses it. It can read and preview templates but not create, edit or
  publish them. Only give an agent a `read_write` key if it is meant to manage
  templates, and only for as long as it needs to.
- Create keys in the dashboard: **Settings → API keys**.

An agent with a send key is one prompt injection away from mailing strangers.
A `send_only` test key caps what that can do. With a live key, keep your
client's confirmation prompt on for the write tools below.

## Install

Each snippet below runs the server with `npx`. Replace `sk_test_…` with your key.

### Claude Code

```bash
claude mcp add onchainsuite -e ONCHAINSUITE_API_KEY=sk_test_… -- npx -y @onchainsuite/mcp
```

Or commit it for the whole project in `.mcp.json`, with the key read from each
developer's environment rather than the file:

```json
{
  "mcpServers": {
    "onchainsuite": {
      "command": "npx",
      "args": ["-y", "@onchainsuite/mcp"],
      "env": { "ONCHAINSUITE_API_KEY": "${ONCHAINSUITE_API_KEY}" }
    }
  }
}
```

### Claude Desktop

Settings → Developer → Edit Config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "onchainsuite": {
      "command": "npx",
      "args": ["-y", "@onchainsuite/mcp"],
      "env": { "ONCHAINSUITE_API_KEY": "sk_test_…" }
    }
  }
}
```

Restart Claude Desktop after saving.

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "onchainsuite": {
      "command": "npx",
      "args": ["-y", "@onchainsuite/mcp"],
      "env": { "ONCHAINSUITE_API_KEY": "sk_test_…" }
    }
  }
}
```

Never commit a file that contains a real key. To point at a staging API, add
`"ONCHAINSUITE_BASE_URL": "https://<staging-api-host>/api/v1"` to `env`.

## Tools

Writes are labelled three ways: the title starts with `WRITE`, so does the
description, and the MCP annotations say `readOnlyHint: false`. Tools that send
mail, cancel mail or change what live mail renders are also
`destructiveHint: true`, so clients that honour annotations ask before running
them.

| Tool | Kind | What it does |
| --- | --- | --- |
| `send_email` | **WRITE, sends mail** | One email: html/text or a `template`, optional `attachments`, `tags`, `scheduled_at`, `idempotency_key`. |
| `send_otp` | **WRITE, sends mail** | A one-time code in the layout Gmail recognises. One recipient; `expires_in_minutes` 1–1440; no 4-digit run in `brand`; `link` must not contain the code; `en`/`en-XX` only. |
| `cancel_email` | **WRITE** | Cancel an email that is still `scheduled`. |
| `create_template` | **WRITE** | A new template; its content becomes the draft. |
| `update_template` | **WRITE** | Edit the draft (`null` clears `alias`, `html` or `text`). Live sends are unaffected until publish. |
| `publish_template` | **WRITE, changes live mail** | Freeze the draft as the next version. An unchanged draft returns the latest version. |
| `list_emails` | read-only | The log, newest first, with filters. No recipient addresses. |
| `get_email` | read-only | One email: per-recipient status, events, template, attachment metadata. |
| `list_templates` | read-only | Templates, with `q` search. |
| `get_template` | read-only | The draft, or one published `version`. |
| `validate_template` | read-only | Render the draft (or a `version`) with variables; lists missing and unknown ones and warnings. Sends nothing. |

Attachments are base64 `content` or a public `https://` `path` that the API
fetches. The server never reads local files, so an injected instruction cannot
use it to mail out files from the machine it runs on.

An API error comes back as a tool result with `isError: true` and
`{ "error": { "code", "message", "status", "details", "request_id", "retry_after", "hint"? } }`,
so the model can see why and correct the call.

## Task tools

The jobs members ask for most, each one fixed chain of dashboard calls:

| Tool | Does | Level |
|---|---|---|
| `find_audience` | Plain description of people → segment rules → how many match and how many email/push can reach. Saves nothing. | read |
| `draft_campaign` | Content + audience (a segment, rules from `find_audience`, or everyone) → a DRAFT campaign, its recipient estimate and pre-send check. Sends nothing. | write |
| `explain_performance` | One campaign's delivery and engagement against the median of the workspace's recent sends, with bounce and complaint flags. | read |
| `recommend_next` | The workspace's retention recommendations (cohort, size, template, play) and latest insight. | read |
| `launch_campaign` | Pre-send check → preview + `confirm_token` → launch on the second call, acknowledging the warnings shown. A block stops it; a new warning means a new preview. | send |

Numbers come from the API unchanged. A rate that cannot be measured yet
(nothing delivered) is `null`, not 0. Rates are percentages.

## In-app for users without wallets

Addressed by your app's own user ID (stored only as a keyed hash). API-key
(stdio) server only.

| Tool | Kind | What it does |
| --- | --- | --- |
| `track_event` | **WRITE** | Record an event for a user; matching journeys start. Optional non-personal `traits`, `payload`, `idempotency_key`. |
| `set_user_traits` | **WRITE** | Merge traits (`null` removes one). Email, phone, name and address are refused. |
| `set_user_subscription` | **WRITE** | `subscribed: false` opts the user out of in-app messages. |
| `send_inapp` | **WRITE, reaches a person** | One message to a `user_id` or `wallet_address`. Two calls: preview + `confirm_token`, then send. |
| `erase_user` | **WRITE, destructive** | Erase everything held for the user. Two calls, like `send_inapp`. |

## Dashboard operations (campaigns, automations, audience, forms, intelligence)

Five more tools reach the rest of the product: everything the backend opens to
agent keys, about 300 operations, generated from the backend's own route list.
They are five tools, not 300, so they fit a model's context and every client's
tool limit.

| Tool | Kind | What it does |
| --- | --- | --- |
| `find_operations` | read-only | Search by `area`, `level` (`read`/`write`/`send`) and words. |
| `describe_operation` | read-only | One operation's path, query, body schema and level. |
| `run_read_operation` | read-only | Run a `read` operation: lists, reports, previews, intelligence queries. |
| `run_write_operation` | **WRITE** | Run a `write` operation: create, update, delete, duplicate, import, tag. Sends nothing. |
| `run_send_operation` | **WRITE, reaches people** | Run a `send` operation: launch, schedule or resume a campaign, publish an automation, test sends. Two calls: the first returns a preview and a `confirm_token`, the second (same arguments plus the token) runs it. |

These need a key **with agent scopes**, created in **Settings → API keys**
with an area and level per scope, e.g. `campaigns:write`, `audience:read`,
`intelligence:read`. The key acts as the member who created it, in that one
workspace, and stops working if that member leaves. `write` includes `read`;
`send` is granted separately and never implied. Test keys can only read.
Billing, members, API keys and exports are never reachable this way.

The workspace must have agent access turned on (the API answers
`API keys are not accepted on this route` until it is).

## Examples to try

With a test key in place, ask your agent:

- *"Send a test email from hello@acme.xyz to me@acme.xyz saying the deploy finished."*
- *"Send a sign-in code 482913 for Acme to ada@example.com, valid 10 minutes."*
- *"Create a template `welcome` with subject 'Welcome, {{ name }}' and a short
  HTML body, preview it with name=Ada, and show me the result before publishing."*
- *"Which emails failed today, and why?"*

## Run it directly

```bash
ONCHAINSUITE_API_KEY=sk_test_… npx -y @onchainsuite/mcp
```

It speaks MCP over stdin/stdout and logs to stderr only. Without a valid key
it exits with a message.

Retention settings and template test sends are deliberately not tools: retention
is a workspace decision for a person (use the CLI or the dashboard), and test
sends are dashboard-only.

## Hosted server (OAuth, no API key)

`onchainsuite-mcp-http` is the server behind `https://mcp.onchainsuite.com/mcp`:
MCP over streamable HTTP, signed in with OAuth 2.1 instead of a key. An app
(Claude, ChatGPT, Cursor…) connects, the member signs in to OnchainSuite, picks
one workspace and ticks what the app may do (view is on by default; create and
edit, and send, are opt-in). The app then holds a 15-minute access token that
this server checks and forwards to the dashboard API, which applies those
scopes, the workspace and the member's role on every call.

Only the dashboard tools are offered (`find_operations`, `describe_operation`,
`run_read_operation`, `run_write_operation`, `run_send_operation`). The email
tools need an API key and stay in the stdio server.

```bash
docker build -f Dockerfile.mcp -t onchainsuite-mcp .
docker run -p 8080:8080 \
  -e MCP_RESOURCE_URL=https://mcp.onchainsuite.com/mcp \
  -e MCP_AUTH_ISSUER=https://api.onchainsuite.com/api/v1/auth \
  -e ONCHAINSUITE_BASE_URL=https://api.onchainsuite.com/api/v1 \
  onchainsuite-mcp
```

`MCP_RESOURCE_URL` must equal the backend's `MCP_RESOURCE_URL`, and the
backend needs `MCP_OAUTH_ENABLED=true`. It serves
`/.well-known/oauth-protected-resource` and `/healthz`. It is stateless except
for send confirmations, which live in memory: run one instance for now.

## Not yet

`send_to_wallet` and `check_sending_ready` from the plan: `send_email` already
accepts one wallet or ENS/SNS name in `to`, and the readiness check waits on a
`GET /domains` route.
