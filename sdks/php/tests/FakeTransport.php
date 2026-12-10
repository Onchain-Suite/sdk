<?php

declare(strict_types=1);

namespace OnchainSuite\Tests;

use OnchainSuite\Transport\Response;
use OnchainSuite\Transport\TransportException;
use OnchainSuite\Transport\TransportInterface;

/** Records every request and answers from a queue of responses or exceptions. */
final class FakeTransport implements TransportInterface
{
    /** @var list<array{method: string, url: string, headers: array<string, string>, body: ?string, timeout: float}> */
    public array $requests = [];

    /** @var list<Response|TransportException> */
    private array $queue;

    public function __construct(Response|TransportException ...$queue)
    {
        $this->queue = $queue;
    }

    public static function json(int $status, mixed $body, array $headers = []): Response
    {
        return new Response($status, $headers + ['Content-Type' => 'application/json'], json_encode($body));
    }

    public function send(string $method, string $url, array $headers, ?string $body, float $timeout): Response
    {
        $this->requests[] = compact('method', 'url', 'headers', 'body', 'timeout');
        if ($this->queue === []) {
            throw new \LogicException('FakeTransport: no response queued for ' . $method . ' ' . $url);
        }
        $next = array_shift($this->queue);
        if ($next instanceof TransportException) {
            throw $next;
        }
        return $next;
    }

    /** @return array{method: string, url: string, headers: array<string, string>, body: ?string, timeout: float} */
    public function last(): array
    {
        return $this->requests[count($this->requests) - 1];
    }

    /** The decoded JSON body of the last request. */
    public function lastBody(): mixed
    {
        $body = $this->last()['body'];
        return $body === null ? null : json_decode($body, true, 512, JSON_THROW_ON_ERROR);
    }
}
