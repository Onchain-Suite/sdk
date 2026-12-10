<?php

declare(strict_types=1);

namespace OnchainSuite\Internal;

use InvalidArgumentException;

/** @internal */
final class Validate
{
    public const MAX_USER_ID_LENGTH = 256;

    /** Trim the user ID and check it is present and at most 256 characters. */
    public static function userId(mixed $userId, string $fn): string
    {
        if (!is_string($userId)) {
            throw new InvalidArgumentException("{$fn}(): userId is required");
        }
        if (preg_match('//u', $userId) !== 1) {
            throw new InvalidArgumentException("{$fn}(): userId must be valid UTF-8");
        }
        $id = self::trim($userId);
        if ($id === '') {
            throw new InvalidArgumentException("{$fn}(): userId is required");
        }
        if (self::length($id) > self::MAX_USER_ID_LENGTH) {
            throw new InvalidArgumentException(
                "{$fn}(): userId must be at most " . self::MAX_USER_ID_LENGTH . ' characters'
            );
        }
        return $id;
    }

    /** Trim ASCII and Unicode whitespace from both ends (like JavaScript's trim). */
    public static function trim(string $value): string
    {
        $trimmed = preg_replace('/^[\s\x{FEFF}\x{00A0}]+|[\s\x{FEFF}\x{00A0}]+$/u', '', $value);
        return $trimmed ?? trim($value);
    }

    /** Length in Unicode code points. */
    public static function length(string $value): int
    {
        $n = preg_match_all('/./su', $value);
        return $n === false ? strlen($value) : $n;
    }
}
