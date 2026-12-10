// Set from package.json at build (esbuild --define), so a release's --version
// and MCP server version always match what npm installed.
declare const __PKG_VERSION__: string | undefined;
export const VERSION = typeof __PKG_VERSION__ === "string" ? __PKG_VERSION__ : "0.0.0-dev";

export const HELP = `onchainsuite: OnchainSuite from your terminal (transactional email and the dashboard API)

Usage: onchainsuite <command> [flags]

Auth
  login                       Save a secret key (asked for without echo, or piped on stdin)
                                --storage auto|keychain|file   --no-verify
  logout                      Forget the saved key for --profile
  whoami                      Which key and API would be used (never prints the key)

Emails
  emails send                 --from --to [--cc --bcc --reply-to] --subject
                              --html|--html-file|--text|--text-file
                              or --template <alias> [--template-version n] [--var k=v ... | --vars json | --vars-file f]
                              [--attach path|https-url ...] [--tag k=v ...] [--header "K: v" ...]
                              [--scheduled-at ISO] [--idempotency-key k] [--file body.json] [--dry-run]
  emails list                 [--status --environment --tag k:v --wallet --created-after --created-before
                               --limit --cursor | --all]
  emails get <id>
  emails cancel <id>
  emails reschedule <id> --at ISO

One-time codes
  otp send                    --from --to --code --brand --purpose sign_in|sign_up|verify_email|reset_password|confirm_action
                              [--expires-in 1-1440 (10)] [--link https-url] [--locale en|en-XX]
                              [--reply-to addr] [--tag k=v ...] [--template alias [--template-version n] --var k=v ...]
                              [--idempotency-key k] [--dry-run]
                              One recipient; the brand may not hold 4+ digits in a row; the link may not hold the code.

Templates
  templates list              [--q text] [--limit n] [--cursor c | --all]
  templates get <ref>         [--version n]
  templates create            --file manifest.json | --name --subject [--alias] [--html|--html-file]
                              [--text|--text-file] [--variable name|name!|name=default ...]
  templates push <manifest>   Create or update the draft from files  [--dry-run] [--publish]
  templates pull <ref>        Write the draft (or --version n) as files  [--out dir]
  templates publish <ref>     Freeze the draft as the next version
  templates validate <ref>    Render the draft (or --version n) without sending  [--var k=v ...] [--strict]
  templates versions <ref>    [--limit n] [--cursor c | --all]
  templates archive <ref> --yes

Settings (retention)
  settings get
  settings set                [--body-retention-days 1-30] [--log-retention-days 30-365]

In-app for users without wallets (by your own user ID; no personal data in traits)
  inapp track <user> <event>  [--trait k=v ...] [--payload json] [--idempotency-key k] [--occurred-at iso]
  inapp traits <user>         [--trait k=v ...] [--unset k ...]
  inapp unsubscribe <user>    Opt out of in-app messages (inapp resubscribe <user> undoes it)
  inapp push                  (--user id | --wallet addr) --title t --body b [--cta-label l --cta-url u]
                              [--template id --var k=v ...] [--dry-run] [--yes]
  inapp erase <user> --yes    Erase everything held for the user (GDPR / CCPA)
  inapp token <user>          Sign a user token locally  [--secret uis_… | $ONCHAINSUITE_USER_SIGNING_SECRET] [--expires-in s]

Dashboard (needs a key with agent scopes, e.g. campaigns:write, audience:read)
  ops                         List operations  [--area a] [--level read|write|send] [--search words]
  ops describe <name>         Parameters and body schema of one operation
  <area> <operation> [ids]    Run one; area is campaigns, automations, audience, forms, intelligence, analytics
  run <area.operation> [ids]  Same, for any area (templates.*, settings.* too)
                              [--param k=v ...] [--query k=v ...] [--body json | --body-file f|-]
                              [--idempotency-key k] [--dry-run] [--yes]
                              Send operations (launch, schedule, publish) and deletes need --yes.
  e.g. onchainsuite campaigns list-campaigns --query limit=20
       onchainsuite campaigns launch-campaign cmp_1 --body '{}' --dry-run

Global flags
  --json                      Machine-readable output; errors as JSON on stderr
  --profile name              Saved key to use (default "default", or ONCHAINSUITE_PROFILE)
  --api-key sk_…              Overrides everything (lands in shell history; prefer env or login)
  --base-url url              API base, e.g. a staging API (or ONCHAINSUITE_BASE_URL)
  -h, --help / --version

Key order: --api-key, then ONCHAINSUITE_API_KEY, then the profile saved by login.
Exit codes: 0 ok, 1 the API refused or the request failed, 2 bad flags or input.
`;
