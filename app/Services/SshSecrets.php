<?php

namespace App\Services;

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Crypt;

/**
 * Server passwords / key passphrases for the logged-in panel user, encrypted with APP_KEY, kept until
 * forgotten. Cache instead of session: parallel requests each write the session back and would drop a
 * fresh secret. A passphrase is stored per key file, so every host using that key unlocks at once.
 */
class SshSecrets
{
    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function get(array $host): ?string
    {
        $value = Cache::get($this->key($host));

        return $value === null ? null : Crypt::decryptString($value['secret']);
    }

    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function has(array $host): bool
    {
        return Cache::has($this->key($host));
    }

    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function put(array $host, string $secret): void
    {
        Cache::forever($this->key($host), ['secret' => Crypt::encryptString($secret)]);
    }

    /**
     * Decrypted private key (OpenSSH PEM) saved after the first successful unlock: decrypting a
     * passphrase-protected key (bcrypt_pbkdf in pure PHP) takes ~10 s, loading the plain one ~3 ms.
     *
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function unlockedKey(array $host): ?string
    {
        $value = Cache::get($this->key($host));

        return isset($value['key']) ? Crypt::decryptString($value['key']) : null;
    }

    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function storeUnlockedKey(array $host, string $pem): void
    {
        $value = Cache::get($this->key($host));
        if ($value !== null) {
            Cache::forever($this->key($host), [...$value, 'key' => Crypt::encryptString($pem)]);
        }
    }

    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    public function forget(array $host): void
    {
        Cache::forget($this->key($host));
    }

    /**
     * @param  array{alias: string, identity: string|null}  $host
     */
    private function key(array $host): string
    {
        return 'ssh-secret:'.auth()->id().':'.sha1($host['identity'] ?? 'host:'.$host['alias']);
    }
}
