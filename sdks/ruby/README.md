# onchainsuite (Ruby)

Server SDK for OnchainSuite: in-app events for web2 users, user tokens for the
browser SDK, and webhook verification. Ruby 2.6 or later, standard library only
(`net/http`, `openssl`, `json`, `base64`).

## Install

```ruby
# Gemfile
gem "onchainsuite"
```

or `gem install onchainsuite`.

## Quickstart

```ruby
require "onchainsuite"

# Reads ONCHAINSUITE_API_KEY (and ONCHAINSUITE_BASE_URL) when not passed.
client = OnchainSuite::Client.new(api_key: ENV["ONCHAINSUITE_API_KEY"])
```

Options: `base_url:` (default `https://api.onchainsuite.com/api/v1`),
`timeout:` in seconds (default 30), `max_retries:` (default 2).

### Track an event

```ruby
client.inapp.track("user_123", "signed_up",
                   traits: { "plan" => "pro" },
                   payload: { "source" => "landing" },
                   idempotency_key: "signup-user_123")
# => {"accepted"=>true, "deduplicated"=>false, ...}
```

`occurred_at:` takes a `Time`, `DateTime`, `Date` or ISO 8601 string and
defaults to now. Other user calls:

```ruby
client.inapp.set_traits("user_123", "plan" => "team", "trial" => nil) # nil removes a trait
client.inapp.set_subscription("user_123", false)                       # opt out of in-app messages
client.inapp.erase_user("user_123")                                    # erase everything; cannot be undone
```

Traits and payloads must not carry personal data (email, phone, name,
address). The API rejects them with `PERSONAL_IDENTIFIER_REJECTED`.

### Push a message

```ruby
client.inapp.push(user_id: "user_123", title: "Welcome", body: "Thanks for joining",
                  cta_label: "Open", cta_url: "https://example.com")
client.inapp.push(wallet_address: "0xabc...", template_id: "tpl_1", variables: { "name" => "gm" })
```

Give exactly one of `user_id` and `wallet_address`.

### User token for the browser SDK

```ruby
token = OnchainSuite.create_user_token("user_123", ENV["ONCHAINSUITE_USER_SIGNING_SECRET"],
                                       expires_in: 3600)
# Pass to the browser SDK: identify({ userId: "user_123", userToken: token })
```

The secret is a `uis_live_…` or `uis_test_…` user signing secret. Keep it on
your server. `expires_in` is 1 to 2,592,000 seconds (30 days).

### Verify a webhook

```ruby
# Rails
event = OnchainSuite.verify_webhook(request.raw_post,
                                    request.headers["X-OnChain-Signature"],
                                    ENV["ONCHAINSUITE_WEBHOOK_SECRET"])
event["type"] # => "email.delivered"
```

Pass the raw body exactly as received. The header argument may also be a Hash
of request headers (including a Rack env). A bad signature, a missing header
or a timestamp more than `tolerance:` seconds (default 300) from now raises
`OnchainSuite::WebhookVerificationError`.

## Errors

Invalid arguments raise `ArgumentError` before any request is sent. Every API
failure raises `OnchainSuite::Error` with `status`, `code`, `message`,
`details`, `request_id` and `retry_after` (seconds). Without an API message,
`message` is `Request failed with status <n>`.

| Code | When |
|---|---|
| `error.code` from the API | for example `PERSONAL_IDENTIFIER_REJECTED` |
| `UNAUTHORIZED` | 401 without a code |
| `FORBIDDEN` | 403 without a code |
| `NOT_FOUND` | 404 without a code |
| `RATE_LIMITED` | 429 without a code |
| `INTERNAL_ERROR` | 5xx without a code |
| `HTTP_ERROR` | any other status without a code |
| `NETWORK_ERROR` | connection failed (`status` 0) |
| `TIMEOUT` | the request timed out (`status` 0) |

```ruby
begin
  client.inapp.set_traits("user_123", "email" => "a@b.com")
rescue OnchainSuite::Error => e
  e.code       # => "PERSONAL_IDENTIFIER_REJECTED"
  e.request_id # quote this to support
end
```

## Retries

A 429 is retried up to `max_retries` times, waiting for `Retry-After` (capped
at 30 s) or backing off 0.5 s × 2^attempt (capped at 8 s, ±25 % jitter).
A 5xx, network error or timeout is retried only for `inapp.track`, which the
server dedupes; `occurred_at` is stamped once so a retry dedupes too.

## Development

```sh
ruby -Ilib -Itest test/run_all.rb   # or: rake test
```

The tests load the shared contract vectors from `../contract/vectors.json`.
`examples/live_check.rb` runs the flow against staging using
`ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and
`ONCHAINSUITE_USER_SIGNING_SECRET`.
