<?php

declare(strict_types=1);

namespace OnchainSuite;

use OnchainSuite\Internal\Json;
use OnchainSuite\Transport\Response;
use OnchainSuite\Transport\TransportException;
use OnchainSuite\Transport\TransportInterface;

/**
 * Auth, the `{ success, data }` envelope, typed errors and retries.
 *
 * Retry policy: a 429 is always retried (the API refuses it before storing
 * anything). A 5xx, a timeout or a dropped connection is ambiguous, so it is
 * retried only for calls marked safe to repeat.
 *
 * @internal Use {@see Client}.
 */
final class HttpClient
{
    public const MAX_RETRY_AFTER_SECONDS = 30.0;
    public const MAX_BACKOFF_SECONDS = 8.0;

    /** @var callable(float): void */
    private $sleep;

    /** @var callable(): float returns a value in [0, 1) */
    private $random;

    public function __construct(
        private readonly string $apiKey,
        private readonly string $baseUrl,
        private readonly float $timeout,
        private readonly int $maxRetries,
        private readonly TransportInterface $transport,
        ?callable $sleep = null,
        ?callable $random = null,
    ) {
        $this->sleep = $sleep ?? static function (float $seconds): void {
            if ($seconds > 0) {
                usleep((int) round($seconds * 1_000_000));
            }
        };
        $this->random = $random ?? static fn (): float => mt_rand() / (mt_getrandmax() + 1);
    }

    /**
     * @param mixed $body null means no body
     */
    public function request(string $method, string $path, mixed $body = null, bool $safeToRepeat = false): mixed
    {
        $url = $this->baseUrl . $path;
        $headers = [
            'Authorization' => 'Bearer ' . $this->apiKey,
            'Accept' => 'application/json',
            'User-Agent' => 'onchainsuite-php/' . Client::VERSION,
        ];
        $encoded = null;
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
            $encoded = Json::encode($body);
        }

        for ($attempt = 0; ; $attempt++) {
            try {
                $response = $this->transport->send($method, $url, $headers, $encoded, $this->timeout);
                $parsed = self::parseBody($response->body);
                if ($response->status >= 200 && $response->status < 300) {
                    return self::unwrap($parsed);
                }
                $error = ErrorFactory::fromResponse($response->status, $parsed, $response);
            } catch (TransportException $e) {
                $error = new OnchainSuiteError(
                    $e->getMessage(),
                    $e->timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
                    0,
                    null,
                    null,
                    null,
                    $e,
                );
            }

            $retryable = $error->status === 429
                || ($safeToRepeat && ($error->status >= 500 || $error->status === 0));
            if (!$retryable || $attempt >= $this->maxRetries) {
                throw $error;
            }
            ($this->sleep)($this->delay($error, $attempt));
        }
    }

    private function delay(OnchainSuiteError $error, int $attempt): float
    {
        if ($error->retryAfter !== null) {
            return min((float) $error->retryAfter, self::MAX_RETRY_AFTER_SECONDS);
        }
        $base = min(self::MAX_BACKOFF_SECONDS, 0.5 * (2 ** $attempt));
        return $base * (0.75 + ($this->random)() * 0.5);
    }

    private static function parseBody(string $text): mixed
    {
        if ($text === '') {
            return null;
        }
        try {
            return json_decode($text, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return $text;
        }
    }

    private static function unwrap(mixed $body): mixed
    {
        if (is_array($body) && array_key_exists('success', $body) && array_key_exists('data', $body)) {
            return $body['data'];
        }
        return $body;
    }
}
