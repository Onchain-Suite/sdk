<?php

declare(strict_types=1);

namespace OnchainSuite\Transport;

use RuntimeException;
use Throwable;

/** No response: the connection failed or the attempt timed out. */
final class TransportException extends RuntimeException
{
    public function __construct(string $message, public readonly bool $timedOut = false, ?Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}
