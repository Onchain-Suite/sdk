<?php

declare(strict_types=1);

namespace OnchainSuite\Transport;

/**
 * Sends one HTTP request. The client handles auth, the envelope, errors and
 * retries; a transport only moves bytes. Inject your own for tests or proxies.
 */
interface TransportInterface
{
    /**
     * @param array<string, string> $headers
     * @param float $timeout seconds for the whole attempt
     *
     * @throws TransportException when no response arrived (network failure or timeout)
     */
    public function send(string $method, string $url, array $headers, ?string $body, float $timeout): Response;
}
