<?php

namespace App\Http\Controllers;

use App\Services\Ssh;
use App\Services\SshConfig;
use App\Services\SshResult;
use App\Services\SshSecrets;
use Illuminate\Http\JsonResponse;

/** What the controllers that act on one server of ~/.ssh/config share: the host, its stack folder, how a result is answered. */
abstract class HostController extends Controller
{
    public function __construct(protected SshConfig $config, protected Ssh $ssh, protected SshSecrets $secrets) {}

    /**
     * @return array{alias: string, hostname: string, user: string, port: int, identity: string|null}
     */
    protected function host(string $alias): array
    {
        return $this->config->find($alias) ?? abort(404, "Host '{$alias}' tidak ada di ssh config");
    }

    /**
     * Bash setting R = the folder file actions are confined to: the stack folder, or the whole server for a host that logs
     * in as root (R empty, so the `"$R"/?*` checks still refuse "/" itself).
     */
    protected function scope(string $alias): string
    {
        return $this->host($alias)['user'] === 'root'
            ? "R=\n"
            // a stack folder the user cannot enter (or that does not exist) falls back to their home
            : 'R=$(realpath -m '.Ssh::quote($this->stackDir($alias)).')'."\n"
                .'{ [ -d "$R" ] && [ -r "$R" ] && [ -x "$R" ]; } || R=$(realpath -m "$HOME")'."\n";
    }

    protected function stackDir(string $alias): string
    {
        $host = $this->host($alias);

        return config("panel.stack_dirs.{$alias}") ?? "/var/www/{$host['user']}";
    }

    protected function output(SshResult $result): JsonResponse
    {
        return response()->json(['ok' => $result->successful(), 'output' => $this->stripAnsi($result->output)]);
    }

    /**
     * Split "@@name" marked output into ['name' => 'body'].
     *
     * @return array<string, string>
     */
    protected function sections(string $output): array
    {
        $sections = [];
        $name = null;
        foreach (explode("\n", str_replace("\r", '', $output)) as $line) {
            if (preg_match('/^@@(\w+)$/', $line, $m)) {
                $name = $m[1];
                $sections[$name] = '';
            } elseif ($name !== null) {
                $sections[$name] .= ($sections[$name] === '' ? '' : "\n").$line;
            }
        }

        return array_map('trim', $sections);
    }

    protected function stripAnsi(string $text): string
    {
        return preg_replace('/\e\[[0-9;?]*[A-Za-z]/', '', $text);
    }
}
