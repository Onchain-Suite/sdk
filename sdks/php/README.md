# OnchainSuite PHP SDK

Server-side PHP client for OnchainSuite in-app messaging: track events for your
web2 users, push messages, sign user tokens for the browser SDK and verify
webhooks.

- PHP 8.1 or later
- Runtime dependencies: `ext-curl` and `ext-json` only

## Install

```bash
composer require onchainsuite/onchainsuite
```

## Quickstart

```php
<?php
require 'vendor/autoload.php';

use OnchainSuite\Client;
use OnchainSuite\OnchainSuiteError;
use OnchainSuite\UserToken;
use OnchainSuite\Webhook;
use OnchainSuite\WebhookVerificationError;

// Reads ONCHAINSUITE_API_KEY (and ONCHAINSUITE_BASE_URL) when no key is passed.
$client = new Client(getenv('ONCHAINSUITE_API_KEY'));
```

### Track an event

```php
$result = $client->inapp->track('user_123', 'signed_up', [
    'traits' => ['plan' => 'pro'],          // non-personal traits only
    'payload' => ['source' => 'web'],       // event properties journeys can branch on
    'idempotencyKey' => 'signup-user_123',  // optional dedupe key
    // 'occurredAt' => new DateTimeImmutable('-5 minutes'), // default: now
]);
// ['accepted' => true, 'deduplicated' => false, ...]
```

`occurredAt` is stamped once, before the first attempt, so a retried request
carries the same time and the server can deduplicate it.

### Traits, subscription and erasure

```php
$client->inapp->setTraits('user_123', ['plan' => 'team', 'trial' => null]); // null removes a trait
$client->inapp->setSubscription('user_123', false); // opt out of in-app messages
$client->inapp->setSubscription('user_123', true);  // opt back in
$client->inapp->eraseUser('user_123');              // erase everything held; cannot be undone
```

Traits and payloads must not carry personal data. Email, phone, name or address
fields are refused with `PERSONAL_IDENTIFIER_REJECTED`.

### Push a message

```php
$client->inapp->push([
    'userId' => 'user_123',          // or 'walletAddress' => '0x...', exactly one of the two
    'title' => 'Welcome aboard',
    'body' => 'Your workspace is ready.',
    'ctaLabel' => 'Open',
    'ctaUrl' => 'https://app.example.com',
]);

// Or a saved template:
$client->inapp->push(['userId' => 'user_123', 'templateId' => 'tpl_123', 'variables' => ['name' => 'Ada']]);
```

### Sign a user token for the browser SDK

```php
$token = UserToken::create('user_123', getenv('ONCHAINSUITE_USER_SIGNING_SECRET'), expiresIn: 3600);
// Hand $token to the browser: identify({ userId: 'user_123', userToken: token })
```

The signing secret starts with `uis_live_` or `uis_test_`. Keep it on your
server. `expiresIn` is 1 second to 30 days.

### Verify a webhook

```php
$raw = file_get_contents('php://input');            // the exact bytes received
$header = $_SERVER['HTTP_X_ONCHAIN_SIGNATURE'] ?? '';

try {
    $event = Webhook::verify($raw, $header, getenv('ONCHAINSUITE_WEBHOOK_SECRET'));
} catch (WebhookVerificationError $e) {
    http_response_code(400);
    exit;
}
// $event['type'], $event['data'], ...
```

Pass the raw body. Re-encoding parsed JSON changes the bytes and the signature
will not match. Timestamps more than 300 seconds from now are rejected; change
that with the `tolerance` argument.

## Options

```php
new Client($apiKey, [
    'baseUrl' => 'https://api.onchainsuite.com/api/v1', // or ONCHAINSUITE_BASE_URL
    'timeout' => 30,        // seconds per attempt
    'maxRetries' => 2,      // 0 turns retries off
    'transport' => $custom, // any OnchainSuite\Transport\TransportInterface
]);
```

### Retries

- A `429` is always retried.
- A `5xx`, a network failure or a timeout is retried only for `inapp->track`,
  which the server deduplicates. Other calls raise straight away.
- The wait follows `Retry-After` (capped at 30 s), or else backs off
  0.5 s, 1 s, 2 s, ... up to 8 s with ±25 % jitter.

## Errors

Every failed call throws `OnchainSuite\OnchainSuiteError` (a `RuntimeException`).
PHP reserves `getCode()` for an integer, so the API's string code is
`getErrorCode()`.

```php
try {
    $client->inapp->setTraits('user_123', ['email' => 'a@b.com']);
} catch (OnchainSuiteError $e) {
    $e->getErrorCode();  // 'PERSONAL_IDENTIFIER_REJECTED'
    $e->getStatus();     // 422 (0 for network failures and timeouts)
    $e->getMessage();    // falls back to "Request failed with status <n>"
    $e->getDetails();    // body.error.details
    $e->getRequestId();  // body meta.requestId / requestId, else the x-request-id header; quote it to support
    $e->getRetryAfter(); // Retry-After header (seconds or HTTP-date), in seconds
}
```

Invalid arguments (a missing or over-long `userId`, `push` without exactly one
of `userId` and `walletAddress`, a bad token secret or lifetime) throw
`InvalidArgumentException` before any request is sent.

| Code | When |
|---|---|
| `body.error.code` | Whatever the API returned, e.g. `PERSONAL_IDENTIFIER_REJECTED` |
| `UNAUTHORIZED` | 401 with no API code |
| `FORBIDDEN` | 403 with no API code |
| `NOT_FOUND` | 404 with no API code |
| `RATE_LIMITED` | 429 with no API code |
| `INTERNAL_ERROR` | 5xx with no API code |
| `HTTP_ERROR` | Any other non-2xx status with no API code |
| `NETWORK_ERROR` | The connection failed |
| `TIMEOUT` | The attempt took longer than `timeout` |
| `WEBHOOK_VERIFICATION_FAILED` | `WebhookVerificationError` from `Webhook::verify` |

## Development

```bash
composer install
vendor/bin/phpunit
```

The tests load the shared contract vectors from `../contract/vectors.json`.

`examples/live_check.php` runs the full flow against staging. It reads
`ONCHAINSUITE_API_KEY`, `ONCHAINSUITE_BASE_URL` and
`ONCHAINSUITE_USER_SIGNING_SECRET`, prints `PASS` or `FAIL` per step and exits 1
on any failure.
