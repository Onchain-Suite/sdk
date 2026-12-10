<?php

declare(strict_types=1);

namespace OnchainSuite;

use DateTimeInterface;
use DateTimeZone;
use InvalidArgumentException;
use OnchainSuite\Internal\Json;
use OnchainSuite\Internal\Validate;

/**
 * `$client->inapp`: in-app messages for web2 users (no wallet), addressed by
 * YOUR user ID. OnchainSuite stores only a keyed hash of the ID.
 *
 * Personal data is refused: traits and payloads with email, phone, name or
 * address fields are rejected with `PERSONAL_IDENTIFIER_REJECTED`. An
 * `sk_test_` key validates every call and writes nothing.
 */
final class InApp
{
    private const TRACK_OPTIONS = ['traits', 'payload', 'idempotencyKey', 'occurredAt'];
    private const PUSH_FIELDS = ['userId', 'walletAddress', 'title', 'body', 'templateId', 'variables', 'ctaLabel', 'ctaUrl'];

    public function __construct(private readonly HttpClient $http)
    {
    }

    /**
     * `POST /inapp/events`: record an event for a user; matching journeys start.
     *
     * @param array{traits?: array<string, string|int|float|bool|null>, payload?: array<string, mixed>, idempotencyKey?: string, occurredAt?: string|DateTimeInterface} $options
     * @return mixed `['accepted' => true, 'deduplicated' => bool, ...]`
     */
    public function track(string $userId, string $event, array $options = []): mixed
    {
        $id = Validate::userId($userId, 'track');
        self::rejectUnknown($options, self::TRACK_OPTIONS, 'track');

        $body = ['userId' => $id, 'event' => $event];
        if (isset($options['traits'])) {
            $body['traits'] = Json::object(self::requireArray($options['traits'], 'track', 'traits'));
        }
        if (isset($options['payload'])) {
            $body['payload'] = Json::object(self::requireArray($options['payload'], 'track', 'payload'));
        }
        if (isset($options['idempotencyKey']) && $options['idempotencyKey'] !== '') {
            $body['idempotencyKey'] = (string) $options['idempotencyKey'];
        }
        // Stamped once, before the first attempt: the server's default dedupe
        // key includes the event time, so a retry must resend the same value.
        $body['occurredAt'] = self::occurredAt($options['occurredAt'] ?? null);

        return $this->http->request('POST', '/inapp/events', $body, true);
    }

    /**
     * `PATCH /inapp/users/{userId}/traits`: merge traits; a null value removes one.
     *
     * @param array<string, string|int|float|bool|null> $traits
     */
    public function setTraits(string $userId, array $traits): mixed
    {
        $id = Validate::userId($userId, 'setTraits');
        return $this->http->request('PATCH', '/inapp/users/' . rawurlencode($id) . '/traits', [
            'traits' => Json::object($traits),
        ]);
    }

    /**
     * `PUT /inapp/users/{userId}/subscription`: false opts the user out of
     * in-app messages; true opts them back in.
     */
    public function setSubscription(string $userId, bool $subscribed): mixed
    {
        $id = Validate::userId($userId, 'setSubscription');
        return $this->http->request('PUT', '/inapp/users/' . rawurlencode($id) . '/subscription', [
            'subscribed' => $subscribed,
        ]);
    }

    /**
     * `DELETE /inapp/users/{userId}`: erase everything held for the user.
     * Cannot be undone.
     */
    public function eraseUser(string $userId): mixed
    {
        $id = Validate::userId($userId, 'eraseUser');
        return $this->http->request('DELETE', '/inapp/users/' . rawurlencode($id));
    }

    /**
     * `POST /inapp/push`: send one in-app message to a user ID or a wallet.
     *
     * @param array{userId?: string, walletAddress?: string, title?: string, body?: string, templateId?: string, variables?: array<string, string>, ctaLabel?: string, ctaUrl?: string} $params
     */
    public function push(array $params): mixed
    {
        self::rejectUnknown($params, self::PUSH_FIELDS, 'push');
        $user = $params['userId'] ?? null;
        $wallet = $params['walletAddress'] ?? null;
        $hasUser = is_string($user) && Validate::trim($user) !== '';
        $hasWallet = is_string($wallet) && Validate::trim($wallet) !== '';
        if ($hasUser === $hasWallet) {
            throw new InvalidArgumentException('push(): give exactly one of userId or walletAddress');
        }

        $body = [];
        foreach (self::PUSH_FIELDS as $field) {
            if (!array_key_exists($field, $params) || $params[$field] === null) {
                continue;
            }
            $body[$field] = $params[$field];
        }
        unset($body['userId'], $body['walletAddress']);
        if ($hasUser) {
            $body = ['userId' => Validate::userId($user, 'push')] + $body;
        } else {
            $body = ['walletAddress' => Validate::trim($wallet)] + $body;
        }
        if (isset($body['variables'])) {
            $body['variables'] = Json::object(self::requireArray($body['variables'], 'push', 'variables'));
        }

        return $this->http->request('POST', '/inapp/push', $body);
    }

    private static function occurredAt(mixed $value): string
    {
        if ($value === null) {
            $value = new \DateTimeImmutable('now');
        }
        if ($value instanceof DateTimeInterface) {
            return \DateTimeImmutable::createFromInterface($value)
                ->setTimezone(new DateTimeZone('UTC'))
                ->format('Y-m-d\TH:i:s.v\Z');
        }
        if (is_string($value) && $value !== '') {
            return $value;
        }
        throw new InvalidArgumentException('track(): occurredAt must be an ISO 8601 string or a DateTimeInterface');
    }

    /**
     * @param array<mixed> $given
     * @param list<string> $allowed
     */
    private static function rejectUnknown(array $given, array $allowed, string $fn): void
    {
        $unknown = array_diff(array_map('strval', array_keys($given)), $allowed);
        if ($unknown !== []) {
            throw new InvalidArgumentException(
                "{$fn}(): unknown option(s) " . implode(', ', $unknown) . '; expected ' . implode(', ', $allowed)
            );
        }
    }

    private static function requireArray(mixed $value, string $fn, string $name): array
    {
        if (!is_array($value)) {
            throw new InvalidArgumentException("{$fn}(): {$name} must be an array");
        }
        return $value;
    }
}
