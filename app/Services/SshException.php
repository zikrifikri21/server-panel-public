<?php

namespace App\Services;

use Illuminate\Http\JsonResponse;
use RuntimeException;

/** Connection / login failure. needsSecret = the UI should ask for a password or key passphrase. */
class SshException extends RuntimeException
{
    public function __construct(string $message, public readonly bool $needsSecret = false)
    {
        parent::__construct($message);
    }

    public function render(): JsonResponse
    {
        return response()->json(['message' => $this->getMessage(), 'needs_secret' => $this->needsSecret], $this->needsSecret ? 401 : 502);
    }
}
