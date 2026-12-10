<?php

declare(strict_types=1);

namespace OnchainSuite;

use OnchainSuite\Transport\Response;

/** @internal Builds an {@see OnchainSuiteError} from a non-2xx response. */
final class ErrorFactory
{
    public static function fromResponse(int $status, mixed $body, Response $response, ?int $now = null): OnchainSuiteError
    {
        $b = is_array($body) ? $body : [];
        $err = isset($b['error']) && is_array($b['error']) ? $b['error'] : [];

        $code = isset($err['code']) && is_string($err['code']) && $err['code'] !== ''
            ? $err['code']
            : self::fallbackCode($status);

        $raw = $err['message'] ?? $b['message'] ?? null;
        if (is_array($raw)) {
            $message = implode('; ', array_map(static fn ($m): string => is_scalar($m) ? (string) $m : Internal\Json::encode($m), $raw));
        } elseif (is_string($raw) && $raw !== '') {
            $message = $raw;
        } else {
            $message = "Request failed with status {$status}";
        }

        // The API nests its own error object inside error.details
        // ({ code, message, details: {...} }); the useful details are one level down.
        $details = $err['details'] ?? null;
        if (is_array($details) && array_key_exists('details', $details)
            && (array_key_exists('code', $details) || array_key_exists('message', $details))) {
            $details = $details['details'];
        }

        // First non-empty of body.meta.requestId, body.requestId, the header;
        // as in the Node SDK, a chosen value of "unknown" means none.
        $meta = isset($b['meta']) && is_array($b['meta']) ? $b['meta'] : [];
        $requestId = self::pickString($meta['requestId'] ?? null)
            ?? self::pickString($b['requestId'] ?? null)
            ?? self::pickString($response->header('x-request-id'));
        if ($requestId === 'unknown') {
            $requestId = null;
        }

        return new OnchainSuiteError(
            $message,
            $code,
            $status,
            $details,
            $requestId,
            self::parseRetryAfter($response->header('retry-after'), $now),
        );
    }

    public static function fallbackCode(int $status): string
    {
        return match (true) {
            $status === 401 => 'UNAUTHORIZED',
            $status === 403 => 'FORBIDDEN',
            $status === 404 => 'NOT_FOUND',
            $status === 429 => 'RATE_LIMITED',
            $status >= 500 => 'INTERNAL_ERROR',
            default => 'HTTP_ERROR',
        };
    }

    private static function pickString(mixed $value): ?string
    {
        return is_string($value) && $value !== '' ? $value : null;
    }

    /** `Retry-After` is delay-seconds or an HTTP-date (RFC 9110 section 10.2.3). */
    public static function parseRetryAfter(?string $value, ?int $now = null): ?int
    {
        if ($value === null) {
            return null;
        }
        $value = trim($value);
        if ($value === '') {
            return null;
        }
        if (ctype_digit($value)) {
            return (int) $value;
        }
        $at = strtotime($value);
        if ($at === false) {
            return null;
        }
        // Seconds from now, rounded up, never below 0.
        return max(0, (int) ceil($at - ($now ?? microtime(true))));
    }
}
