<?php

/**
 * Live check against staging. Reads ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL
 * and ONCHAINSUITE_USER_SIGNING_SECRET; prints PASS or FAIL per step and exits
 * 1 on any failure. Never prints the key or the secret.
 *
 *     ONCHAINSUITE_API_KEY=sk_test_... \
 *     ONCHAINSUITE_BASE_URL=https://staging-api.example/api/v1 \
 *     ONCHAINSUITE_USER_SIGNING_SECRET=uis_test_... \
 *     php examples/live_check.php
 */

declare(strict_types=1);

$autoload = __DIR__ . '/../vendor/autoload.php';
if (is_file($autoload)) {
    require $autoload;
} else {
    spl_autoload_register(static function (string $class): void {
        if (str_starts_with($class, 'OnchainSuite\\')) {
            $file = __DIR__ . '/../src/' . str_replace('\\', '/', substr($class, 13)) . '.php';
            if (is_file($file)) {
                require $file;
            }
        }
    });
}

use OnchainSuite\Client;
use OnchainSuite\OnchainSuiteError;
use OnchainSuite\UserToken;

$apiKey = getenv('ONCHAINSUITE_API_KEY') ?: null;
$baseUrl = getenv('ONCHAINSUITE_BASE_URL') ?: null;
$secret = getenv('ONCHAINSUITE_USER_SIGNING_SECRET') ?: null;

if ($apiKey === null || $baseUrl === null) {
    fwrite(STDERR, "Set ONCHAINSUITE_API_KEY and ONCHAINSUITE_BASE_URL (staging).\n");
    exit(1);
}

$failed = false;
$secrets = array_filter([$apiKey, $secret]);

/** Print one step's outcome, scrubbing anything that looks like the key or secret. */
$step = static function (string $name, callable $fn) use (&$failed, $secrets): void {
    try {
        $detail = $fn();
        echo "PASS  {$name}" . (is_string($detail) && $detail !== '' ? "  ({$detail})" : '') . "\n";
    } catch (Throwable $e) {
        $failed = true;
        $msg = $e instanceof OnchainSuiteError
            ? sprintf('%s %d: %s', $e->getErrorCode(), $e->getStatus(), $e->getMessage())
            : get_class($e) . ': ' . $e->getMessage();
        echo "FAIL  {$name}  (" . str_replace($secrets, '[redacted]', $msg) . ")\n";
    }
};

$check = static function (bool $ok, string $what): void {
    if (!$ok) {
        throw new RuntimeException($what);
    }
};

$client = new Client($apiKey, ['baseUrl' => $baseUrl]);
$userId = 'php_live_check_' . bin2hex(random_bytes(6));
$idempotencyKey = 'php-live-' . bin2hex(random_bytes(8));

$step('track', function () use ($client, $userId, $check) {
    $r = $client->inapp->track($userId, 'live_check_started', ['traits' => ['plan' => 'free']]);
    $check(is_array($r) && ($r['accepted'] ?? false) === true, 'expected accepted=true');
    return '';
});

$step('track with idempotency key', function () use ($client, $userId, $idempotencyKey, $check) {
    $r = $client->inapp->track($userId, 'live_check_dedupe', ['idempotencyKey' => $idempotencyKey]);
    $check(is_array($r) && ($r['accepted'] ?? false) === true, 'expected accepted=true');
    return '';
});

$step('track again with the same key is deduplicated', function () use ($client, $userId, $idempotencyKey, $check) {
    $r = $client->inapp->track($userId, 'live_check_dedupe', ['idempotencyKey' => $idempotencyKey]);
    $check(is_array($r) && ($r['deduplicated'] ?? false) === true, 'expected deduplicated=true');
    return '';
});

$step('set traits', function () use ($client, $userId) {
    $client->inapp->setTraits($userId, ['plan' => 'pro', 'country' => 'NG']);
    return '';
});

$step('unset trait (null)', function () use ($client, $userId) {
    $client->inapp->setTraits($userId, ['country' => null]);
    return '';
});

$step('unsubscribe', function () use ($client, $userId) {
    $client->inapp->setSubscription($userId, false);
    return '';
});

$step('resubscribe', function () use ($client, $userId) {
    $client->inapp->setSubscription($userId, true);
    return '';
});

$step('email trait is rejected', function () use ($client, $userId) {
    try {
        $client->inapp->setTraits($userId, ['email' => 'live-check@example.com']);
    } catch (OnchainSuiteError $e) {
        if ($e->getErrorCode() === 'PERSONAL_IDENTIFIER_REJECTED') {
            return 'PERSONAL_IDENTIFIER_REJECTED';
        }
        throw $e;
    }
    throw new RuntimeException('expected PERSONAL_IDENTIFIER_REJECTED, the call succeeded');
});

$step('push to user', function () use ($client, $userId) {
    $client->inapp->push(['userId' => $userId, 'title' => 'Live check', 'body' => 'PHP SDK live check']);
    return '';
});

$step('erase user', function () use ($client, $userId) {
    $client->inapp->eraseUser($userId);
    return '';
});

$step('createUserToken', function () use ($userId, $secret, $check) {
    $check($secret !== null, 'ONCHAINSUITE_USER_SIGNING_SECRET is not set');
    $now = time();
    $token = UserToken::create($userId, $secret, 600, $now);
    $parts = explode('.', $token);
    $check(count($parts) === 3, 'expected three parts');
    $payload = json_decode(base64_decode(strtr($parts[1], '-_', '+/')), true);
    $check($payload === ['sub' => $userId, 'iat' => $now, 'exp' => $now + 600], 'unexpected payload');
    $sig = rtrim(strtr(base64_encode(hash_hmac('sha256', $parts[0] . '.' . $parts[1], $secret, true)), '+/', '-_'), '=');
    $check(hash_equals($sig, $parts[2]), 'signature does not verify');
    return '';
});

exit($failed ? 1 : 0);
