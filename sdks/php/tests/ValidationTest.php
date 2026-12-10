<?php

declare(strict_types=1);

namespace OnchainSuite\Tests;

use InvalidArgumentException;
use OnchainSuite\Client;
use OnchainSuite\UserToken;
use OnchainSuite\Webhook;
use OnchainSuite\WebhookVerificationError;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class ValidationTest extends TestCase
{
    private FakeTransport $transport;

    private function client(): Client
    {
        $this->transport = new FakeTransport();
        return new Client('sk_test_fake', ['transport' => $this->transport]);
    }

    public static function badUserIds(): iterable
    {
        yield 'empty' => [''];
        yield 'whitespace' => ["  \t\n "];
        yield 'too long' => [str_repeat('x', 257)];
        yield 'too long multibyte' => [str_repeat('ü', 257)];
        yield 'invalid utf-8' => ["\xC3\x28"];
    }

    #[DataProvider('badUserIds')]
    public function testEveryMethodRejectsBadUserIdBeforeTheNetwork(string $userId): void
    {
        $client = $this->client();
        $calls = [
            fn () => $client->inapp->track($userId, 'e'),
            fn () => $client->inapp->setTraits($userId, ['a' => 1]),
            fn () => $client->inapp->setSubscription($userId, true),
            fn () => $client->inapp->eraseUser($userId),
            fn () => $client->inapp->push(['userId' => $userId, 'title' => 't']),
            fn () => UserToken::create($userId, 'uis_test_x'),
        ];
        foreach ($calls as $i => $call) {
            try {
                $call();
                self::fail("call {$i} did not throw");
            } catch (InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
        self::assertSame([], $this->transport->requests);
    }

    public function testUserIdOf256CharactersAfterTrimIsAccepted(): void
    {
        $id = str_repeat('ü', 256);
        $token = UserToken::create('  ' . $id . '  ', 'uis_live_x', 60, 1000);
        $payload = json_decode(base64_decode(strtr(explode('.', $token)[1], '-_', '+/')), true);
        self::assertSame(['sub' => $id, 'iat' => 1000, 'exp' => 1060], $payload);
    }

    public static function badPushParams(): iterable
    {
        yield 'neither' => [['title' => 'x']];
        yield 'both' => [['userId' => 'u1', 'walletAddress' => '0x1']];
        yield 'blank user' => [['userId' => '   ']];
        yield 'blank wallet' => [['walletAddress' => '']];
        yield 'null both' => [['userId' => null, 'walletAddress' => null]];
        yield 'unknown field' => [['userId' => 'u1', 'message' => 'typo']];
    }

    #[DataProvider('badPushParams')]
    public function testPushValidation(array $params): void
    {
        $client = $this->client();
        try {
            $client->inapp->push($params);
            self::fail('push did not throw');
        } catch (InvalidArgumentException) {
            self::assertSame([], $this->transport->requests);
        }
    }

    public function testTrackRejectsUnknownOption(): void
    {
        $client = $this->client();
        $this->expectException(InvalidArgumentException::class);
        $client->inapp->track('u1', 'e', ['idempotency_key' => 'x']);
    }

    public function testTokenExpiresInBounds(): void
    {
        self::assertCount(3, explode('.', UserToken::create('u', 'uis_test_x', 1)));
        self::assertCount(3, explode('.', UserToken::create('u', 'uis_test_x', 2592000)));
        $this->expectException(InvalidArgumentException::class);
        UserToken::create('u', 'uis_test_x', -5);
    }

    public function testTokenUsesCurrentTimeByDefault(): void
    {
        $before = time();
        $token = UserToken::create('u', 'uis_test_x');
        $payload = json_decode(base64_decode(strtr(explode('.', $token)[1], '-_', '+/')), true);
        self::assertGreaterThanOrEqual($before, $payload['iat']);
        self::assertLessThanOrEqual(time(), $payload['iat']);
        self::assertSame(3600, $payload['exp'] - $payload['iat']);
        self::assertStringNotContainsString('=', $token);
    }

    public function testTokenRejectsApiKeyAsSecret(): void
    {
        $this->expectException(InvalidArgumentException::class);
        UserToken::create('u', 'sk_test_abc');
    }

    public function testClientRequiresKey(): void
    {
        putenv('ONCHAINSUITE_API_KEY');
        $this->expectException(InvalidArgumentException::class);
        new Client();
    }

    public function testClientRejectsBadOptions(): void
    {
        foreach ([['maxRetries' => -1], ['timeout' => 0], ['transport' => new \stdClass()], ['base_url' => 'x']] as $opts) {
            try {
                new Client('sk_test_x', $opts);
                self::fail('accepted ' . json_encode(array_keys($opts)));
            } catch (InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
    }

    public function testWebhookRequiresSecret(): void
    {
        $this->expectException(InvalidArgumentException::class);
        Webhook::verify('{}', 't=1,v1=' . str_repeat('a', 64), '');
    }

    public function testWebhookRejectsSignedNonJson(): void
    {
        $secret = 'whsec_x';
        $now = 1765368000;
        $sig = hash_hmac('sha256', $now . '.not json', $secret);
        $this->expectException(WebhookVerificationError::class);
        Webhook::verify('not json', "t={$now},v1={$sig}", $secret, 300, $now);
    }

    public function testWebhookAcceptsUppercaseHexAndUsesClockByDefault(): void
    {
        $secret = 'whsec_x';
        $now = time();
        $sig = strtoupper(hash_hmac('sha256', $now . '.{"id":"evt_2"}', $secret));
        self::assertSame(['id' => 'evt_2'], Webhook::verify('{"id":"evt_2"}', "t={$now}, v1={$sig}", $secret));
    }
}
