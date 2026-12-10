<?php

declare(strict_types=1);

namespace OnchainSuite;

use InvalidArgumentException;

/**
 * Verifies OnchainSuite webhooks.
 *
 *     X-OnChain-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]
 *     v1 = hex(HMAC-SHA256(secret, "<t>." . raw body))
 */
final class Webhook
{
    public const SIGNATURE_HEADER = 'X-OnChain-Signature';
    public const DEFAULT_TOLERANCE = 300;

    /**
     * Returns the parsed event, or throws {@see WebhookVerificationError}.
     *
     * @param string $rawBody the request body exactly as received (`file_get_contents('php://input')`),
     *                        never re-encoded JSON
     * @param string $header the X-OnChain-Signature header value
     * @param int $tolerance reject timestamps further than this many seconds from now
     * @param int|null $now Unix seconds (tests); defaults to the current time
     * @return array<mixed>
     */
    public static function verify(string $rawBody, string $header, string $secret, int $tolerance = self::DEFAULT_TOLERANCE, ?int $now = null): array
    {
        if ($secret === '') {
            throw new InvalidArgumentException('Webhook::verify(): the endpoint signing secret is required');
        }
        if (trim($header) === '') {
            throw new WebhookVerificationError('Missing X-OnChain-Signature header');
        }

        $timestamp = null;
        $signatures = [];
        foreach (explode(',', $header) as $part) {
            $eq = strpos($part, '=');
            if ($eq === false) {
                continue;
            }
            $key = trim(substr($part, 0, $eq));
            $value = trim(substr($part, $eq + 1));
            if ($key === 't' && preg_match('/^\d+$/', $value) === 1) {
                $timestamp = (int) $value;
            } elseif ($key === 'v1' && preg_match('/^[0-9a-fA-F]{64}$/', $value) === 1) {
                $signatures[] = strtolower($value);
            }
            // Any other scheme is ignored.
        }
        if ($timestamp === null) {
            throw new WebhookVerificationError('Signature header has no timestamp (t=)');
        }
        if ($signatures === []) {
            throw new WebhookVerificationError('Signature header has no v1 signature');
        }

        $expected = hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);
        $valid = false;
        foreach ($signatures as $signature) {
            // Check every candidate, no early exit, so timing does not reveal which matched.
            $valid = hash_equals($expected, $signature) || $valid;
        }
        if (!$valid) {
            throw new WebhookVerificationError('Signature does not match the payload');
        }

        if (abs(($now ?? time()) - $timestamp) > $tolerance) {
            throw new WebhookVerificationError("Timestamp is outside the {$tolerance}s tolerance");
        }

        try {
            $event = json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new WebhookVerificationError('Payload is signed but is not JSON');
        }
        if (!is_array($event)) {
            throw new WebhookVerificationError('Payload is signed but is not a JSON object');
        }
        return $event;
    }
}
