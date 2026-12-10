<?php

declare(strict_types=1);

namespace OnchainSuite\Tests;

use InvalidArgumentException;
use OnchainSuite\UserToken;
use OnchainSuite\Webhook;
use OnchainSuite\WebhookVerificationError;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** Every case in sdks/contract/vectors.json, loaded by relative path. */
final class VectorsTest extends TestCase
{
    private static function vectors(): array
    {
        $path = __DIR__ . '/../../contract/vectors.json';
        $json = file_get_contents($path);
        if ($json === false) {
            throw new \RuntimeException("Cannot read {$path}");
        }
        return json_decode($json, true, 512, JSON_THROW_ON_ERROR);
    }

    public static function tokenCases(): iterable
    {
        $v = self::vectors()['userToken'];
        foreach ($v['cases'] as $i => $case) {
            yield "case {$i}" => [$v['signingSecret'], $case];
        }
    }

    #[DataProvider('tokenCases')]
    public function testUserTokenMatchesVector(string $secret, array $case): void
    {
        $token = UserToken::create($case['userId'], $secret, $case['expiresIn'], $case['iat']);
        self::assertSame($case['token'], $token);
    }

    public static function tokenRejects(): iterable
    {
        $v = self::vectors()['userToken'];
        foreach ($v['reject'] as $case) {
            yield $case['reason'] => [$v['signingSecret'], $case];
        }
    }

    #[DataProvider('tokenRejects')]
    public function testUserTokenRejects(string $secret, array $case): void
    {
        $this->expectException(InvalidArgumentException::class);
        UserToken::create(
            $case['userId'],
            $case['signingSecret'] ?? $secret,
            $case['expiresIn'] ?? 3600,
            1765368000,
        );
    }

    public static function webhookValid(): iterable
    {
        $v = self::vectors()['webhook'];
        foreach ($v['valid'] as $i => $case) {
            yield "valid {$i}" => [$v, $case];
        }
    }

    #[DataProvider('webhookValid')]
    public function testWebhookAcceptsValid(array $v, array $case): void
    {
        $event = Webhook::verify($v['body'], $case['header'], $v['secret'], $v['toleranceSeconds'], $case['now']);
        self::assertSame(json_decode($v['body'], true), $event);
        self::assertSame('evt_1', $event['id']);
    }

    public static function webhookInvalid(): iterable
    {
        $v = self::vectors()['webhook'];
        foreach ($v['invalid'] as $case) {
            yield $case['reason'] => [$v, $case];
        }
    }

    #[DataProvider('webhookInvalid')]
    public function testWebhookRejectsInvalid(array $v, array $case): void
    {
        $this->expectException(WebhookVerificationError::class);
        Webhook::verify($v['body'], $case['header'], $v['secret'], $v['toleranceSeconds'], $case['now']);
    }

    public function testVectorHeaderName(): void
    {
        self::assertSame(self::vectors()['webhook']['header'], Webhook::SIGNATURE_HEADER);
    }
}
