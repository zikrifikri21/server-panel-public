<?php

namespace App\Http\Controllers;

use App\Services\SshConfig;
use App\Services\SshSecrets;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Crypt;

/**
 * Tokens for scripts/terminal-server.mjs (WebSocket on 127.0.0.1, real `ssh` from this machine), started here when it
 * is not running. Neither keystrokes nor file contents then pass through PHP:
 *  - token():   interactive shell, any host (ServerController::exec stays for the stack.sh buttons);
 *  - fsToken(): one kept-open ssh connection for the code editor, confined like ServerController's file endpoints
 *               (the stack folder, the whole server for root), which stay as the fallback.
 */
class TtyController extends Controller
{
    public function __construct(private SshConfig $config, private SshSecrets $secrets) {}

    public function token(string $host): JsonResponse
    {
        $user = $this->user($host);
        abort_if($user === null, 404);

        return response()->json(['url' => $this->url(['kind' => 'tty', 'host' => $host] + ($user === 'root' ? [] : ['dir' => config("panel.stack_dirs.{$host}") ?? "/var/www/{$user}"]))]);
    }

    public function fsToken(string $host): JsonResponse
    {
        $user = $this->user($host);
        abort_if($user === null, 404);
        // same scope as HostController::scope(): '' = the whole server
        $scope = $user === 'root' ? '' : (config("panel.stack_dirs.{$host}") ?? "/var/www/{$user}");

        return response()->json(['url' => $this->url(['kind' => 'fs', 'host' => $host, 'scope' => $scope])]);
    }

    /** Dashboard: scripts/health.sh streaming a sample every 2 s over one ssh connection (key hosts; others poll HTTP). */
    public function healthToken(string $host): JsonResponse
    {
        abort_if($this->user($host) === null, 404);

        return response()->json(['url' => $this->url(['kind' => 'health', 'host' => $host])]);
    }

    private function user(string $host): ?string
    {
        return $this->config->find($host)['user'] ?? null;
    }

    /**
     * ws:// URL with a signed, 60 s, single-use token (the server remembers used signatures). A password / passphrase
     * the user entered rides along encrypted (Crypt, APP_KEY): the browser carries it but cannot read it.
     */
    private function url(array $claims): string
    {
        $port = (int) config('panel.terminal_port');
        $this->ensureServer($port);
        $secret = $this->secrets->get($this->config->find($claims['host']));
        if ($secret !== null) {
            $claims['pw'] = Crypt::encryptString($secret);
        }
        $b64 = fn (string $s) => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
        $body = $b64(json_encode($claims + [
            'u' => auth()->id(),
            'config' => config('panel.ssh_config'),
            'exp' => time() + 60,
            'n' => bin2hex(random_bytes(8)),
        ]));

        return "ws://127.0.0.1:{$port}/?t={$body}.".$b64(hash_hmac('sha256', $body, config('app.key'), true));
    }

    private function ensureServer(int $port): void
    {
        if ($this->listening($port)) {
            return;
        }
        $node = config('panel.node_bin');
        $script = base_path('scripts/terminal-server.mjs');
        $log = storage_path('logs/terminal-server.log');
        if (PHP_OS_FAMILY === 'Windows') {
            // WMI creates it outside this process tree: it inherits none of the web server's handles (sockets, pipes),
            // so it neither holds Apache's port nor keeps this request open. ShowWindow = 0: its console starts hidden,
            // and a hidden console is not handed to Windows Terminal (which would open a window on the desktop).
            // node writes its own log (argv[3]): no `cmd /c ... >> log` around it, so no second console.
            $cmd = sprintf('"%s" "%s" %d "%s"', $node, $script, $port, $log);
            $ps = sprintf(
                '$ProgressPreference = \'SilentlyContinue\'; '
                ."\$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; "
                ."Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '%s'; CurrentDirectory = '%s'; ProcessStartupInformation = \$si } | Out-Null",
                str_replace("'", "''", $cmd), str_replace("'", "''", base_path())
            );
            // -EncodedCommand: no cmd/powershell quoting to get wrong
            exec('powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand '.base64_encode(mb_convert_encoding($ps, 'UTF-16LE', 'UTF-8')).' 2>NUL');
        } else {
            exec('nohup '.escapeshellarg($node).' '.escapeshellarg($script)." {$port} >> ".escapeshellarg($log).' 2>&1 < /dev/null &');
        }
        for ($i = 0; $i < 30 && ! $this->listening($port); $i++) {
            usleep(100_000);
        }
        abort_unless($this->listening($port), 503, "terminal-server tidak mau jalan — lihat {$log}");
    }

    private function listening(int $port): bool
    {
        $s = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.3);

        return $s ? fclose($s) : false;
    }
}
