<?php

declare(strict_types=1);

namespace OnchainSuite;

use RuntimeException;
use Throwable;

/**
 * The one error type for every failed API call.
 *
 * PHP's Exception::$code is an int, so the API's string code lives in
 * getErrorCode() (and the read-only $errorCode property). getCode() stays 0.
 */
class OnchainSuiteError extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly string $errorCode,
        public readonly int $status = 0,
        public readonly mixed $details = null,
        public readonly ?string $requestId = null,
        public readonly ?int $retryAfter = null,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    /** The HTTP status, or 0 for network failures and timeouts. */
    public function getStatus(): int
    {
        return $this->status;
    }

    /** The API's error code, e.g. `RATE_LIMITED` or `PERSONAL_IDENTIFIER_REJECTED`. */
    public function getErrorCode(): string
    {
        return $this->errorCode;
    }

    /** `body.error.details` from the response, when the API sent any. */
    public function getDetails(): mixed
    {
        return $this->details;
    }

    /** The `x-request-id` response header; quote it to support. */
    public function getRequestId(): ?string
    {
        return $this->requestId;
    }

    /** The `Retry-After` response header, in seconds. */
    public function getRetryAfter(): ?int
    {
        return $this->retryAfter;
    }
}
