<?php

declare(strict_types=1);

namespace OnchainSuite\Internal;

/** @internal */
final class Json
{
    public const FLAGS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR;

    public static function encode(mixed $value): string
    {
        return json_encode($value, self::FLAGS);
    }

    /**
     * A key/value map for the wire. PHP's `[]` would encode as a JSON array,
     * so an empty map becomes `{}`.
     *
     * @param array<string, mixed> $map
     */
    public static function object(array $map): array|\stdClass
    {
        return $map === [] ? new \stdClass() : $map;
    }
}
