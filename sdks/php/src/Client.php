<?php

declare(strict_types=1);

namespace OnchainSuite;

use InvalidArgumentException;
use OnchainSuite\Transport\CurlTransport;
use OnchainSuite\Transport\TransportInterface;

/**
 * The OnchainSuite server client. Keep the secret key on your server.
 *
 *     $client = new OnchainSuite\Client(getenv('ONCHAINSUITE_API_KEY'));
 *     $client->inapp->track('user_123', 'signed_up');
 */
final class Client
{
    public const VERSION = '0.1.0';
    public const DEFAULT_BASE_URL = 'https://api.onchainsuite.com/api/v1';
    public const DEFAULT_TIMEOUT = 30.0;
    public const DEFAULT_MAX_RETRIES = 2;

    private const OPTIONS = ['baseUrl', 'timeout', 'maxRetries', 'transport', 'sleep', 'random'];

    public readonly InApp $inapp;

    /**
     * @param string|null $apiKey a secret key (`sk_live_...` / `sk_test_...`); defaults to ONCHAINSUITE_API_KEY
     * @param array{baseUrl?: string, timeout?: int|float, maxRetries?: int, transport?: TransportInterface, sleep?: callable(float): void, random?: callable(): float} $options
     *        `timeout` is in seconds per attempt. `sleep` and `random` exist for tests.
     */
    public function __construct(?string $apiKey = null, array $options = [])
    {
        $unknown = array_diff(array_map('strval', array_keys($options)), self::OPTIONS);
        if ($unknown !== []) {
            throw new InvalidArgumentException('OnchainSuite\\Client: unknown option(s) ' . implode(', ', $unknown));
        }

        $key = $apiKey ?? self::env('ONCHAINSUITE_API_KEY');
        if ($key === null || trim($key) === '') {
            throw new InvalidArgumentException(
                'OnchainSuite\\Client: pass a secret API key (sk_live_... / sk_test_...) or set ONCHAINSUITE_API_KEY'
            );
        }

        $baseUrl = $options['baseUrl'] ?? self::env('ONCHAINSUITE_BASE_URL') ?? self::DEFAULT_BASE_URL;
        if (!is_string($baseUrl) || $baseUrl === '') {
            throw new InvalidArgumentException('OnchainSuite\\Client: baseUrl must be a non-empty string');
        }

        $timeout = $options['timeout'] ?? self::DEFAULT_TIMEOUT;
        if ((!is_int($timeout) && !is_float($timeout)) || $timeout <= 0) {
            throw new InvalidArgumentException('OnchainSuite\\Client: timeout must be a positive number of seconds');
        }

        $maxRetries = $options['maxRetries'] ?? self::DEFAULT_MAX_RETRIES;
        if (!is_int($maxRetries) || $maxRetries < 0) {
            throw new InvalidArgumentException('OnchainSuite\\Client: maxRetries must be a whole number, 0 or more');
        }

        $transport = $options['transport'] ?? new CurlTransport();
        if (!$transport instanceof TransportInterface) {
            throw new InvalidArgumentException('OnchainSuite\\Client: transport must implement ' . TransportInterface::class);
        }

        $http = new HttpClient(
            $key,
            rtrim($baseUrl, '/'),
            (float) $timeout,
            $maxRetries,
            $transport,
            $options['sleep'] ?? null,
            $options['random'] ?? null,
        );
        $this->inapp = new InApp($http);
    }

    /** Keep the key out of var_dump() and print_r() output. */
    public function __debugInfo(): array
    {
        return ['inapp' => '(OnchainSuite\\InApp)'];
    }

    private static function env(string $name): ?string
    {
        $value = getenv($name);
        if ($value === false || $value === '') {
            $value = $_ENV[$name] ?? null;
        }
        return is_string($value) && $value !== '' ? $value : null;
    }
}
