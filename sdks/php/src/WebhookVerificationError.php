<?php

declare(strict_types=1);

namespace OnchainSuite;

/** A webhook that is not authentic, too old, or not JSON. Answer it with a 400. */
class WebhookVerificationError extends OnchainSuiteError
{
    public const CODE = 'WEBHOOK_VERIFICATION_FAILED';

    public function __construct(string $message)
    {
        parent::__construct($message, self::CODE);
    }
}
