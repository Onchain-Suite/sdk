<?php

declare(strict_types=1);

namespace OnchainSuite\Tests;

use OnchainSuite\Client;
use OnchainSuite\ErrorFactory;
use OnchainSuite\OnchainSuiteError;
use OnchainSuite\Transport\Response;
use OnchainSuite\Transport\TransportException;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class ErrorsAndRetriesTest extends TestCase
{
    private const KEY = 'sk_test_fake_key_for_unit_tests';

    /** @var list<float> */
    private array $sleeps = [];

    private function client(FakeTransport $t, array $options = []): Client
    {
        $this->sleeps = [];
        return new Client(self::KEY, $options + [
            'baseUrl' => 'https://api.example.test/api/v1',
            'transport' => $t,
            'sleep' => function (float $s): void { $this->sleeps[] = $s; },
            'random' => static fn (): float => 0.5, // no jitter
        ]);
    }

    private function catch(callable $fn): OnchainSuiteError
    {
        try {
            $fn();
        } catch (OnchainSuiteError $e) {
            return $e;
        }
        self::fail('Expected OnchainSuiteError');
    }

    public function testEnvelopeErrorIsMapped(): void
    {
        $t = new FakeTransport(FakeTransport::json(422, [
            'success' => false,
            'error' => [
                'code' => 'PERSONAL_IDENTIFIER_REJECTED',
                'message' => 'Traits may not contain email',
                'details' => ['field' => 'traits.email'],
            ],
        ], ['X-Request-Id' => 'req_abc']));
        $e = $this->catch(fn () => $this->client($t)->inapp->setTraits('u1', ['email' => 'a@b.test']));

        self::assertInstanceOf(\RuntimeException::class, $e);
        self::assertSame(422, $e->getStatus());
        self::assertSame('PERSONAL_IDENTIFIER_REJECTED', $e->getErrorCode());
        self::assertSame('PERSONAL_IDENTIFIER_REJECTED', $e->errorCode);
        self::assertSame(0, $e->getCode());
        self::assertSame('Traits may not contain email', $e->getMessage());
        self::assertSame(['field' => 'traits.email'], $e->getDetails());
        self::assertSame('req_abc', $e->getRequestId());
        self::assertNull($e->getRetryAfter());
        self::assertCount(1, $t->requests);
        self::assertStringNotContainsString(self::KEY, $e->getMessage());
    }

    public function testArrayMessageIsJoined(): void
    {
        $t = new FakeTransport(FakeTransport::json(400, ['message' => ['event must be a string', 'userId is required'], 'statusCode' => 400]));
        $e = $this->catch(fn () => $this->client($t)->inapp->setSubscription('u1', true));
        self::assertSame('HTTP_ERROR', $e->getErrorCode());
        self::assertSame('event must be a string; userId is required', $e->getMessage());
        self::assertNull($e->getDetails());
    }

    public static function fallbackCodes(): iterable
    {
        yield [400, 'HTTP_ERROR'];
        yield [401, 'UNAUTHORIZED'];
        yield [403, 'FORBIDDEN'];
        yield [404, 'NOT_FOUND'];
        yield [409, 'HTTP_ERROR'];
        yield [422, 'HTTP_ERROR'];
        yield [500, 'INTERNAL_ERROR'];
        yield [502, 'INTERNAL_ERROR'];
        yield [418, 'HTTP_ERROR'];
    }

    #[DataProvider('fallbackCodes')]
    public function testFallbackCodeAndMessage(int $status, string $code): void
    {
        $t = new FakeTransport(new Response($status, [], 'not json'));
        $e = $this->catch(fn () => $this->client($t)->inapp->setSubscription('u1', true));
        self::assertSame($status, $e->getStatus());
        self::assertSame($code, $e->getErrorCode());
        self::assertSame("Request failed with status {$status}", $e->getMessage());
        self::assertNull($e->getRequestId());
        self::assertCount(1, $t->requests, 'setSubscription is not safe to repeat');
    }

    public function testEmptyCodeAndNullMessageFallBack(): void
    {
        $t = new FakeTransport(FakeTransport::json(403, ['error' => ['code' => '', 'message' => null], 'message' => 'outer']));
        $e = $this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'));
        self::assertSame('FORBIDDEN', $e->getErrorCode());
        self::assertSame('outer', $e->getMessage());
    }

    public function testNestedDetailsAreUnwrappedOneLevel(): void
    {
        $t = new FakeTransport(FakeTransport::json(400, ['success' => false, 'error' => [
            'code' => 'VALIDATION_ERROR',
            'message' => 'bad',
            'details' => ['code' => 'VALIDATION_ERROR', 'message' => 'bad', 'details' => ['field' => 'event']],
        ]]));
        $e = $this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'));
        self::assertSame(['field' => 'event'], $e->getDetails());

        // An object that merely has a "details" key (no code/message) is kept as is.
        $t = new FakeTransport(FakeTransport::json(400, ['error' => ['details' => ['details' => 'x', 'other' => 1]]]));
        $e = $this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'));
        self::assertSame(['details' => 'x', 'other' => 1], $e->getDetails());
    }

    public function testRequestIdPrecedence(): void
    {
        $cases = [
            [['meta' => ['requestId' => 'req_meta'], 'requestId' => 'req_body'], 'req_meta'],
            [['meta' => ['requestId' => ''], 'requestId' => 'req_body'], 'req_body'],
            [['error' => ['code' => 'X']], 'req_header'],
            [['meta' => ['requestId' => 'unknown']], null],
        ];
        foreach ($cases as [$body, $expected]) {
            $t = new FakeTransport(FakeTransport::json(400, $body, ['X-Request-Id' => 'req_header']));
            $e = $this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'));
            self::assertSame($expected, $e->getRequestId(), json_encode($body));
        }
        $t = new FakeTransport(FakeTransport::json(400, [], ['X-Request-Id' => 'unknown']));
        self::assertNull($this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'))->getRequestId());
    }

    public function testRetryAfterHeaderParsing(): void
    {
        self::assertSame(7, ErrorFactory::parseRetryAfter(' 7 '));
        self::assertNull(ErrorFactory::parseRetryAfter(null));
        self::assertNull(ErrorFactory::parseRetryAfter('soon'));
        self::assertSame(120, ErrorFactory::parseRetryAfter('Thu, 10 Dec 2026 12:02:00 GMT', 1765368000));
        self::assertSame(0, ErrorFactory::parseRetryAfter('Thu, 10 Dec 2026 11:00:00 GMT', 1765368000));
    }

    public function test429IsRetriedHonouringRetryAfter(): void
    {
        $t = new FakeTransport(
            FakeTransport::json(429, ['error' => ['code' => 'RATE_LIMITED', 'message' => 'slow down']], ['Retry-After' => '3']),
            FakeTransport::json(200, ['success' => true, 'data' => ['ok' => true]]),
        );
        // setTraits is NOT marked safe, but a 429 is always retried.
        $result = $this->client($t)->inapp->setTraits('u1', ['plan' => 'pro']);
        self::assertSame(['ok' => true], $result);
        self::assertCount(2, $t->requests);
        self::assertSame([3.0], $this->sleeps);
        self::assertSame($t->requests[0]['body'], $t->requests[1]['body']);
    }

    public function testRetryAfterIsCappedAt30Seconds(): void
    {
        $t = new FakeTransport(
            FakeTransport::json(429, [], ['Retry-After' => '3600']),
            FakeTransport::json(200, ['success' => true, 'data' => null]),
        );
        $this->client($t)->inapp->eraseUser('u1');
        self::assertSame([30.0], $this->sleeps);
    }

    public function test429WithoutRetryAfterBacksOffExponentially(): void
    {
        $t = new FakeTransport(
            FakeTransport::json(429, []),
            FakeTransport::json(429, []),
            FakeTransport::json(429, ['error' => ['code' => 'RATE_LIMITED']], ['Retry-After' => '9']),
        );
        $e = $this->catch(fn () => $this->client($t)->inapp->eraseUser('u1'));
        self::assertSame('RATE_LIMITED', $e->getErrorCode());
        self::assertSame(429, $e->getStatus());
        self::assertSame(9, $e->getRetryAfter());
        self::assertCount(3, $t->requests, 'initial attempt + maxRetries (2)');
        self::assertSame([0.5, 1.0], $this->sleeps);
    }

    public function testJitterStaysWithin25Percent(): void
    {
        foreach ([0.0, 0.999999] as $r) {
            $t = new FakeTransport(FakeTransport::json(429, []), FakeTransport::json(200, []));
            $this->client($t, ['random' => static fn (): float => $r])->inapp->eraseUser('u1');
            self::assertEqualsWithDelta($r === 0.0 ? 0.375 : 0.625, $this->sleeps[0], 0.0001);
        }
    }

    public function testMaxRetriesZeroDisablesRetry(): void
    {
        $t = new FakeTransport(FakeTransport::json(429, []));
        $e = $this->catch(fn () => $this->client($t, ['maxRetries' => 0])->inapp->eraseUser('u1'));
        self::assertSame('RATE_LIMITED', $e->getErrorCode());
        self::assertCount(1, $t->requests);
        self::assertSame([], $this->sleeps);
    }

    public function test5xxIsRetriedOnlyForTrack(): void
    {
        $t = new FakeTransport(FakeTransport::json(500, []));
        $e = $this->catch(fn () => $this->client($t)->inapp->push(['userId' => 'u1', 'title' => 't']));
        self::assertSame('INTERNAL_ERROR', $e->getErrorCode());
        self::assertCount(1, $t->requests);

        $t = new FakeTransport(FakeTransport::json(500, []), FakeTransport::json(502, []), FakeTransport::json(503, []));
        $e = $this->catch(fn () => $this->client($t)->inapp->track('u1', 'opened'));
        self::assertSame(503, $e->getStatus());
        self::assertCount(3, $t->requests);
    }

    public function testNetworkErrorAndTimeoutCodes(): void
    {
        $t = new FakeTransport(new TransportException('Network error: connection refused'));
        $e = $this->catch(fn () => $this->client($t)->inapp->setTraits('u1', []));
        self::assertSame('NETWORK_ERROR', $e->getErrorCode());
        self::assertSame(0, $e->getStatus());
        self::assertCount(1, $t->requests);

        $t = new FakeTransport(
            new TransportException('Request timed out after 30000 ms', true),
            new TransportException('Network error: reset'),
            FakeTransport::json(202, ['success' => true, 'data' => ['accepted' => true]]),
        );
        $result = $this->client($t)->inapp->track('u1', 'opened');
        self::assertSame(['accepted' => true], $result);
        self::assertCount(3, $t->requests);

        $t = new FakeTransport(new TransportException('Request timed out after 30000 ms', true));
        $e = $this->catch(fn () => $this->client($t, ['maxRetries' => 0])->inapp->track('u1', 'opened'));
        self::assertSame('TIMEOUT', $e->getErrorCode());
    }
}
