<?php

declare(strict_types=1);

namespace OnchainSuite\Tests;

use OnchainSuite\Client;
use PHPUnit\Framework\TestCase;

final class InAppTest extends TestCase
{
    private const KEY = 'sk_test_fake_key_for_unit_tests';
    private const BASE = 'https://api.example.test/api/v1';

    private function client(FakeTransport $t, array $options = []): Client
    {
        return new Client(self::KEY, $options + ['baseUrl' => self::BASE . '/', 'transport' => $t]);
    }

    private static function assertCommonHeaders(array $request, bool $hasBody): void
    {
        $h = $request['headers'];
        self::assertSame('Bearer ' . self::KEY, $h['Authorization']);
        self::assertSame('application/json', $h['Accept']);
        self::assertSame('onchainsuite-php/0.1.0', $h['User-Agent']);
        if ($hasBody) {
            self::assertSame('application/json', $h['Content-Type']);
        } else {
            self::assertArrayNotHasKey('Content-Type', $h);
            self::assertNull($request['body']);
        }
    }

    public function testTrackSendsEventAndUnwrapsEnvelope(): void
    {
        $t = new FakeTransport(FakeTransport::json(202, ['success' => true, 'data' => ['accepted' => true, 'deduplicated' => false]]));
        $result = $this->client($t)->inapp->track('  user_123  ', 'signed_up', [
            'traits' => ['plan' => 'pro', 'beta' => null],
            'payload' => ['source' => 'web', 'url' => 'https://x.test/a'],
            'idempotencyKey' => 'idem_1',
            'occurredAt' => '2026-12-10T12:00:00.000Z',
        ]);

        self::assertSame(['accepted' => true, 'deduplicated' => false], $result);
        $req = $t->last();
        self::assertSame('POST', $req['method']);
        self::assertSame(self::BASE . '/inapp/events', $req['url']);
        self::assertSame(30.0, $req['timeout']);
        self::assertCommonHeaders($req, true);
        self::assertSame([
            'userId' => 'user_123',
            'event' => 'signed_up',
            'traits' => ['plan' => 'pro', 'beta' => null],
            'payload' => ['source' => 'web', 'url' => 'https://x.test/a'],
            'idempotencyKey' => 'idem_1',
            'occurredAt' => '2026-12-10T12:00:00.000Z',
        ], $t->lastBody());
        // Slashes stay literal.
        self::assertStringContainsString('"https://x.test/a"', $req['body']);
    }

    public function testTrackOmitsUnsetFieldsAndStampsOccurredAt(): void
    {
        $t = new FakeTransport(FakeTransport::json(202, ['success' => true, 'data' => ['accepted' => true]]));
        $before = microtime(true);
        $this->client($t)->inapp->track('u1', 'opened');
        $after = microtime(true);

        $body = $t->lastBody();
        self::assertSame(['userId', 'event', 'occurredAt'], array_keys($body));
        self::assertStringNotContainsString('null', $t->last()['body']);
        self::assertMatchesRegularExpression('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/', $body['occurredAt']);
        $stamp = (float) (new \DateTimeImmutable($body['occurredAt']))->format('U.u');
        self::assertGreaterThanOrEqual(floor($before * 1000) / 1000, $stamp);
        self::assertLessThanOrEqual($after + 0.001, $stamp);
    }

    public function testTrackConvertsDateTimeToUtc(): void
    {
        $t = new FakeTransport(FakeTransport::json(202, ['success' => true, 'data' => []]));
        $when = new \DateTimeImmutable('2026-12-10 13:00:00.123456', new \DateTimeZone('Europe/Berlin'));
        $this->client($t)->inapp->track('u1', 'opened', ['occurredAt' => $when]);
        self::assertSame('2026-12-10T12:00:00.123Z', $t->lastBody()['occurredAt']);
    }

    public function testTrackEmptyTraitsEncodeAsObject(): void
    {
        $t = new FakeTransport(FakeTransport::json(202, ['success' => true, 'data' => []]));
        $this->client($t)->inapp->track('u1', 'opened', ['traits' => [], 'occurredAt' => '2026-12-10T12:00:00.000Z']);
        self::assertStringContainsString('"traits":{}', $t->last()['body']);
    }

    public function testTrackRetrySendsTheSameOccurredAt(): void
    {
        $t = new FakeTransport(
            FakeTransport::json(503, ['success' => false, 'error' => ['code' => 'SERVER_ERROR', 'message' => 'down']]),
            FakeTransport::json(202, ['success' => true, 'data' => ['accepted' => true]]),
        );
        $sleeps = [];
        $this->client($t, ['sleep' => function (float $s) use (&$sleeps): void { $sleeps[] = $s; }])
            ->inapp->track('u1', 'opened');
        self::assertCount(2, $t->requests);
        self::assertSame($t->requests[0]['body'], $t->requests[1]['body']);
        self::assertCount(1, $sleeps);
    }

    public function testSetTraits(): void
    {
        $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => ['ok' => true]]));
        $result = $this->client($t)->inapp->setTraits('user/1 ü', ['plan' => 'pro', 'old' => null]);
        self::assertSame(['ok' => true], $result);
        $req = $t->last();
        self::assertSame('PATCH', $req['method']);
        self::assertSame(self::BASE . '/inapp/users/user%2F1%20%C3%BC/traits', $req['url']);
        self::assertCommonHeaders($req, true);
        self::assertSame(['traits' => ['plan' => 'pro', 'old' => null]], $t->lastBody());
        self::assertSame('{"traits":{"plan":"pro","old":null}}', $req['body']);
    }

    public function testPathKeepsUnreservedCharactersLiteral(): void
    {
        $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => null]));
        $this->client($t)->inapp->eraseUser('A-z_0.9~');
        self::assertSame(self::BASE . '/inapp/users/A-z_0.9~', $t->last()['url']);
    }

    public function testSetSubscription(): void
    {
        $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => ['ok' => true, 'subscribed' => false]]));
        $result = $this->client($t)->inapp->setSubscription('u1', false);
        self::assertSame(['ok' => true, 'subscribed' => false], $result);
        $req = $t->last();
        self::assertSame('PUT', $req['method']);
        self::assertSame(self::BASE . '/inapp/users/u1/subscription', $req['url']);
        self::assertCommonHeaders($req, true);
        self::assertSame('{"subscribed":false}', $req['body']);
    }

    public function testEraseUserHasNoBody(): void
    {
        $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => ['erased' => true]]));
        $result = $this->client($t)->inapp->eraseUser('u1');
        self::assertSame(['erased' => true], $result);
        $req = $t->last();
        self::assertSame('DELETE', $req['method']);
        self::assertSame(self::BASE . '/inapp/users/u1', $req['url']);
        self::assertCommonHeaders($req, false);
    }

    public function testPushToUserSendsOnlyGivenFields(): void
    {
        $t = new FakeTransport(FakeTransport::json(201, ['success' => true, 'data' => ['id' => 'msg_1']]));
        $result = $this->client($t)->inapp->push([
            'userId' => ' u1 ',
            'title' => 'Hi',
            'body' => 'Welcome',
            'ctaUrl' => null,
        ]);
        self::assertSame(['id' => 'msg_1'], $result);
        $req = $t->last();
        self::assertSame('POST', $req['method']);
        self::assertSame(self::BASE . '/inapp/push', $req['url']);
        self::assertCommonHeaders($req, true);
        self::assertSame(['userId' => 'u1', 'title' => 'Hi', 'body' => 'Welcome'], $t->lastBody());
    }

    public function testPushToWalletWithTemplate(): void
    {
        $t = new FakeTransport(FakeTransport::json(201, ['success' => true, 'data' => ['id' => 'msg_2']]));
        $this->client($t)->inapp->push([
            'walletAddress' => '0xabc',
            'templateId' => 'tpl_1',
            'variables' => ['name' => 'Ada'],
            'ctaLabel' => 'Open',
            'ctaUrl' => 'https://x.test/open',
        ]);
        self::assertSame([
            'walletAddress' => '0xabc',
            'templateId' => 'tpl_1',
            'variables' => ['name' => 'Ada'],
            'ctaLabel' => 'Open',
            'ctaUrl' => 'https://x.test/open',
        ], $t->lastBody());
    }

    public function testBodyWithoutEnvelopeIsReturnedAsIs(): void
    {
        $t = new FakeTransport(FakeTransport::json(200, ['ok' => true]));
        self::assertSame(['ok' => true], $this->client($t)->inapp->setSubscription('u1', true));
    }

    public function testEmptyBodyReturnsNull(): void
    {
        $t = new FakeTransport(new \OnchainSuite\Transport\Response(204, [], ''));
        self::assertNull($this->client($t)->inapp->eraseUser('u1'));
    }

    public function testEnvironmentFallback(): void
    {
        putenv('ONCHAINSUITE_API_KEY=sk_test_from_env');
        putenv('ONCHAINSUITE_BASE_URL=https://env.example.test/api/v1');
        try {
            $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => null]));
            (new Client(null, ['transport' => $t]))->inapp->eraseUser('u1');
            self::assertSame('Bearer sk_test_from_env', $t->last()['headers']['Authorization']);
            self::assertSame('https://env.example.test/api/v1/inapp/users/u1', $t->last()['url']);
        } finally {
            putenv('ONCHAINSUITE_API_KEY');
            putenv('ONCHAINSUITE_BASE_URL');
        }
    }

    public function testDefaultBaseUrlAndTimeoutOption(): void
    {
        putenv('ONCHAINSUITE_BASE_URL');
        $t = new FakeTransport(FakeTransport::json(200, ['success' => true, 'data' => null]));
        (new Client(self::KEY, ['transport' => $t, 'timeout' => 5]))->inapp->eraseUser('u1');
        self::assertSame('https://api.onchainsuite.com/api/v1/inapp/users/u1', $t->last()['url']);
        self::assertSame(5.0, $t->last()['timeout']);
    }

    public function testDebugOutputHidesKey(): void
    {
        $client = new Client(self::KEY, ['transport' => new FakeTransport()]);
        self::assertStringNotContainsString(self::KEY, print_r($client, true));
    }
}
