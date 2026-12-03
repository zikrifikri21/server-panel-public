<?php

namespace App\Services;

/**
 * Reads Host blocks from an OpenSSH client config. Wildcard patterns and Match blocks are skipped.
 */
class SshConfig
{
    public function __construct(private string $path) {}

    /**
     * @return array<string, array{alias: string, hostname: string, user: string, port: int, identity: string|null}>
     */
    public function hosts(): array
    {
        if (! is_file($this->path)) {
            return [];
        }

        $hosts = [];
        $current = [];

        foreach (file($this->path, FILE_IGNORE_NEW_LINES) as $line) {
            $line = trim(preg_replace('/\s#.*$|^#.*$/', '', $line));
            if ($line === '' || ! preg_match('/^(\S+?)\s*[=\s]\s*(.+)$/', $line, $m)) {
                continue;
            }
            [$key, $value] = [strtolower($m[1]), trim($m[2], " \t\"")];

            if ($key === 'host' || $key === 'match') {
                $current = [];
                if ($key === 'host') {
                    foreach (preg_split('/\s+/', $value) as $alias) {
                        if (! preg_match('/[*?!]/', $alias)) {
                            $current[] = $alias;
                            $hosts[$alias] = ['alias' => $alias, 'hostname' => $alias, 'user' => '', 'port' => 22, 'identity' => null];
                        }
                    }
                }

                continue;
            }

            foreach ($current as $alias) {
                match ($key) {
                    'hostname' => $hosts[$alias]['hostname'] = $value,
                    'user' => $hosts[$alias]['user'] = $value,
                    'port' => $hosts[$alias]['port'] = (int) $value,
                    'identityfile' => $hosts[$alias]['identity'] ??= $this->expandHome($value),
                    default => null,
                };
            }
        }

        return $hosts;
    }

    /**
     * @return array{alias: string, hostname: string, user: string, port: int, identity: string|null}|null
     */
    public function find(string $alias): ?array
    {
        return $this->hosts()[$alias] ?? null;
    }

    /** "~/.ssh/key" relative to the folder holding the config (…/.ssh) → absolute path. */
    private function expandHome(string $path): string
    {
        return preg_replace('#^~(?=[/\\\\])#', dirname($this->path, 2), $path);
    }
}
