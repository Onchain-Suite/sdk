# @onchainsuite/cli

`onchainsuite`, the OnchainSuite transactional Email API from your terminal:
send email and one-time codes, keep templates as files in git, and read the
email log. It is a thin layer over
[`@onchainsuite/sdk/server`](../../README.md#transactional-email-server), so
the CLI and the SDK speak to the API the same way.

Node 18.17+. No runtime dependencies.

```bash
npx @onchainsuite/cli --help
# or install it once
npm i -g @onchainsuite/cli
onchainsuite --help
```

## Sign in

```bash
onchainsuite login
# Secret API key (sk_live_… or sk_test_…):   ← typed or pasted, never echoed
```

The key is checked against the API (a one-email `GET /emails`, which every
scope may call), then stored:

- in the **OS keychain** when there is one: macOS Keychain, or the Secret
  Service (GNOME Keyring, KWallet) through `secret-tool` on Linux;
- otherwise in `~/.config/onchainsuite/config.json` (or
  `$XDG_CONFIG_HOME/onchainsuite/`), written with mode `0600` in a `0700`
  directory.

The key is never printed. Commands show a hint like `sk_test_…a1b2` instead.

```bash
onchainsuite login --storage file          # force the file (e.g. a container)
echo "$KEY" | onchainsuite login           # CI: read from stdin, no prompt
onchainsuite login --profile staging --base-url https://<staging-api-host>/api/v1
onchainsuite whoami                        # which key and API would be used
onchainsuite logout
```

The key is looked up in this order: `--api-key`, then the `ONCHAINSUITE_API_KEY`
environment variable, then the profile saved by `login` (`--profile`, or
`ONCHAINSUITE_PROFILE`, default `default`). `--api-key` works but lands in
your shell history, so prefer the other two.

Start with an `sk_test_` key: every check runs and the email is logged, but
nothing is delivered. Give scripts and CI a `send_only` key, which can send
and read its own emails and nothing else.

## Send an email

```bash
onchainsuite emails send \
  --from "Acme <receipts@acme.xyz>" \
  --to ada@example.com \
  --subject "Your receipt" \
  --html-file receipt.html \
  --tag kind=receipt \
  --idempotency-key receipt-1042
```

`onchainsuite send …` is the same command. Other flags: `--cc`, `--bcc`,
`--reply-to` (each repeatable), `--text` / `--text-file`, `--header "X-Order-Id: 42"`,
`--scheduled-at 2026-12-03T09:00:00Z` (up to 72 hours ahead), and
`--file body.json` to give the whole request body as JSON (flags override it).
`--dry-run` prints the request and sends nothing.

Always pass `--idempotency-key` for a send that matters: a repeat with the same
key within 24 hours returns the first id and sends nothing.

### By template

```bash
onchainsuite emails send \
  --from "Acme <hello@acme.xyz>" --to ada@example.com \
  --template welcome --var name=Ada --var plan=pro
```

`--template-version 3` pins a version (the default is the latest published
one). Variables can also come as JSON: `--vars '{"items":[1,2]}'` or
`--vars-file vars.json`.

### With attachments

```bash
onchainsuite emails send \
  --from "Acme <billing@acme.xyz>" --to ada@example.com \
  --subject "Invoice 1042" --text "Attached." \
  --attach ./invoice-1042.pdf \
  --attach https://cdn.acme.xyz/terms.pdf
```

A local file is read and base64-encoded; an `https://` URL is fetched by the
API (no redirects: give the final URL). At most 10 files and 10 MB per email;
executables and scripts (`.exe`, `.js`, `.ps1`, …) are refused. A URL the API
cannot fetch fails with `ATTACHMENT_FETCH_FAILED` and a `details.reason`.

## Send a one-time code

```bash
onchainsuite otp send \
  --from "Acme <security@acme.xyz>" --to ada@example.com \
  --code 794884 --brand Acme --purpose sign_in --expires-in 10 \
  --idempotency-key login-attempt-8812
```

The API lays the email out so Gmail can show its "Copy code" card: the code in
the subject, once in the body on its own line, and an expiry line. Gmail decides
whether to show the card, so it cannot be guaranteed. You generate and check
the code; this only delivers it. `--purpose` is one of `sign_in`, `sign_up`,
`verify_email`, `reset_password`, `confirm_action`. Add `--link` for a magic
link, `--reply-to`, `--tag app=web` (up to 8; `kind` and `purpose` are set by
the API), or `--template my-otp [--template-version 2] --var color=blue` to use
your own template (the API injects `code`, `brand`, `purpose`, `expires_at` and
`link`). `--dry-run` masks the code.

These are refused before anything is sent (exit 2): more than one recipient,
`--expires-in` outside 1–1440, a brand with 4 or more digits in a row (it would
read as a second code) or with `<` `>`, a `--link` that is not https or that
contains the code, and a `--locale` other than `en` / `en-XX`.

## Templates as files

A template is a JSON manifest with its bodies beside it, so it diffs and
reviews like code:

```json
{
  "name": "Welcome",
  "alias": "welcome",
  "subject": "Welcome to Acme, {{ name }}",
  "html_file": "welcome.html",
  "text_file": "welcome.txt",
  "variables": [{ "name": "name", "required": true }, { "name": "plan", "default": "free" }]
}
```

```bash
onchainsuite templates pull welcome --out emails/       # writes welcome.json, .html, .txt
$EDITOR emails/welcome.html
onchainsuite templates push emails/welcome.json --dry-run   # which fields would change
onchainsuite templates push emails/welcome.json             # create, or update the draft
onchainsuite templates validate welcome --var name=Ada      # render the draft; sends nothing
onchainsuite templates publish welcome                      # live sends use it from now on
onchainsuite templates versions welcome                     # newest first; --all for every page
```

The alias identifies the template, so the same files push to staging and
production, where the ids differ. `push` only changes the **draft**: sends keep
using the last published version until you `publish` (or `push --publish`). A
body the manifest no longer has is cleared from the draft. Publishing an
unchanged draft returns the latest version rather than a new one, so it is safe
to re-run. `validate` renders the draft unless you pass `--version n`.

Variables in a manifest or `--variable` are `name`, `name!` (required) or
`name=default`; a required variable cannot also have a default.

`validate` exits 1 when a required variable is missing. With `--strict` it also
exits 1 on unknown variables or warnings (such as an OTP template whose subject
lacks the code), so it can gate CI:

```bash
onchainsuite templates validate welcome --vars-file fixtures/welcome.json --strict
```

Also: `templates list [--q text] [--all]`, `templates get <alias> [--version n]`,
`templates create --name … --subject … [--variable name! --variable plan=free]`,
`templates archive <alias> --yes`.

## Retention

```bash
onchainsuite settings get
onchainsuite settings set --body-retention-days 7      # 1-30; bodies and attachments
onchainsuite settings set --log-retention-days 90      # 30-365; the emails themselves
```

Reading needs a `read_write` or `read_only` key, changing a `read_write` key.
One-time-code bodies always go after 24 hours.

Sending a template test to a teammate is a dashboard-only action (no API key
can do it), so the CLI does not have it.

## In-app for users without wallets

By your own user ID. Traits are sent as text and typed by the API.

```bash
onchainsuite inapp track user_123 plan_upgraded --trait plan=pro --payload '{"seats":5}'
onchainsuite inapp traits user_123 --trait country=NG --unset trial
onchainsuite inapp unsubscribe user_123          # inapp resubscribe undoes it
onchainsuite inapp push --user user_123 --title "Welcome" --body "Glad you are here." --dry-run
onchainsuite inapp push --user user_123 --title "Welcome" --body "Glad you are here." --yes
onchainsuite inapp erase user_123 --yes          # GDPR / CCPA; cannot be undone
onchainsuite inapp token user_123 --secret uis_test_…   # sign a user token locally, for testing identify()
```

## Read the log

```bash
onchainsuite emails list --status failed --limit 20
onchainsuite emails list --tag kind:receipt --created-after 2026-12-01T00:00:00Z --all
onchainsuite emails get em_123          # recipients, events, template, attachments
onchainsuite emails cancel em_123       # a scheduled email
onchainsuite emails reschedule em_123 --at 2026-12-04T09:00:00Z
```

## The dashboard API

Campaigns, automations, audience, forms, intelligence and analytics, from the
same generated catalog as the MCP server. Needs a key with agent scopes
(`campaigns:write`, `audience:read`, …; see the MCP README).

```bash
onchainsuite ops --area campaigns --level send         # what can I run?
onchainsuite ops describe campaigns.create-campaign    # parameters and body
onchainsuite campaigns list-campaigns --query limit=20
onchainsuite campaigns get-campaign cmp_123            # positionals fill path parameters
onchainsuite run forms.create --body-file form.json    # any area, by full name
onchainsuite campaigns launch-campaign cmp_123 --body '{}' --dry-run
onchainsuite campaigns launch-campaign cmp_123 --body '{}' --yes
```

Send operations (launch, schedule, resume, publish, test sends) and deletes
refuse to run without `--yes`; `--dry-run` prints the exact request instead.
`templates.*` and `settings.*` dashboard operations go through `run`, because
`templates` and `settings` are the transactional-email commands.

## Scripts and CI

- `--json` prints the API's data as JSON on stdout. Errors go to stderr, as
  `{"error":{"code","message","status","details","request_id","retry_after"}}`
  with `--json`, or as one readable line without it.
- Exit codes: `0` success; `1` the API refused the request or it failed
  (the error's `code` says why); `2` bad flags or input, before any request.

```bash
id=$(onchainsuite emails send --json --from … --to … --subject … --text … | jq -r .id)
onchainsuite emails get "$id" --json | jq .status
```

## Not yet

These are in the plan but wait on backend routes: device-code `login` in the
browser, `keys`, `domains`, `doctor`, `init`, `emails tail` and
`webhooks listen`.
