<?php

declare(strict_types=1);

namespace OnchainSuite;

use InvalidArgumentException;
use OnchainSuite\Internal\Validate;

/**
 * Signs a user token on YOUR server, for the browser SDK's
 * `identify({ userId, userToken })`. Never ship the secret to a browser.
 */
final class UserToken
{
    public const MAX_EXPIRES_IN = 2592000; // 30 days

    private const JSON_FLAGS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR;

    /**
     * @param string $secret the user signing secret (`uis_live_...` / `uis_test_...`), not an API key
     * @param int $expiresIn lifetime in seconds, 1 to 2592000
     * @param int|null $now Unix seconds to use as `iat` (tests); defaults to the current time
     */
    public static function create(string $userId, string $secret, int $expiresIn = 3600, ?int $now = null): string
    {
        $sub = Validate::userId($userId, 'UserToken::create');
        if (preg_match('/^uis_(live|test)_/', $secret) !== 1) {
            throw new InvalidArgumentException(
                'UserToken::create(): pass the user signing secret (uis_live_... / uis_test_...), not an API key'
            );
        }
        if ($expiresIn < 1 || $expiresIn > self::MAX_EXPIRES_IN) {
            throw new InvalidArgumentException('UserToken::create(): expiresIn must be whole seconds, 1 to 30 days');
        }

        $iat = $now ?? time();
        $header = self::b64url(json_encode(['alg' => 'HS256', 'typ' => 'JWT'], self::JSON_FLAGS));
        $payload = self::b64url(json_encode(['sub' => $sub, 'iat' => $iat, 'exp' => $iat + $expiresIn], self::JSON_FLAGS));
        $signature = self::b64url(hash_hmac('sha256', $header . '.' . $payload, $secret, true));

        return $header . '.' . $payload . '.' . $signature;
    }

    private static function b64url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }
}
