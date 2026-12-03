<?php

namespace App\Console\Commands;

use App\Http\Controllers\FileController;
use App\Http\Controllers\ServerController;
use App\Models\User;
use App\Services\SshConfig;
use App\Services\SshException;
use Illuminate\Console\Command;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Symfony\Component\HttpKernel\Exception\HttpExceptionInterface;

/**
 * The panel as an MCP server over stdio (newline-delimited JSON-RPC), for Claude Code / Claude Desktop:
 *   claude mcp add server-panel -- php /path/to/artisan mcp:serve
 * Every tool is a ServerController action, so validation, the stack-folder confinement and the dangerous-command
 * confirmation are the panel's own. Runs as a panel user: SSH passwords / passphrases saved in the panel are reused.
 */
class McpServe extends Command
{
    protected $signature = 'mcp:serve {--user= : Email of the panel user to act as (default: the first user)}';

    protected $description = 'Serve the panel as an MCP server over stdio (for Claude)';

    private const HOST = ['host' => 'Host alias, from list_servers'];

    /** tool => [ServerController method, description, [argument => description], required arguments, changes something] */
    private const TOOLS = [
        'list_servers' => [null, 'Servers the panel manages (Host entries of ~/.ssh/config).', [], [], false],
        'overview' => ['overview', 'One server: uptime, load, memory, disk, the stack folder, apps.list, docker containers, GitHub repos, commits pulled but not deployed yet.', self::HOST, ['host'], false],
        'health' => ['health', 'One health sample of a server (CPU, memory, disk, containers).', self::HOST, ['host'], false],
        'test_apps' => ['test', '`stack.sh test`: HTTP status of every app through the stack\'s nginx.', self::HOST, ['host'], false],
        'logs' => ['logs', 'Last 200 log lines of one docker compose service.', self::HOST + ['service' => 'Service name, from overview'], ['host', 'service'], false],
        'read_file' => [[FileController::class, 'readFile'], 'Read a text file (up to 2 MB) inside the stack folder. Returns content and sha; write_file needs that sha.', self::HOST + ['path' => 'Absolute path'], ['host', 'path'], false],
        'write_file' => [[FileController::class, 'writeFile'], 'Overwrite an existing text file inside the stack folder. Refused when the file changed since read_file.', self::HOST + ['path' => 'Absolute path', 'content' => 'The whole new content', 'sha' => 'sha from read_file'], ['host', 'path', 'content', 'sha'], true],
        'git_pull' => ['gitPull', '`git pull --ff-only` in one folder of the stack folder. Does not deploy.', self::HOST + ['folder' => 'Folder name in the stack folder'], ['host', 'folder'], true],
        'deploy' => ['deploy', '`stack.sh deploy [app]`: build and (re)start one app, or all of them. Can take minutes.', self::HOST + ['app' => 'App name from apps.list; omit for all apps'], ['host'], true],
        'backup' => ['backup', '`stack.sh backup <app>`: dump the app\'s database to backups/ in the stack folder.', self::HOST + ['app' => 'App name from apps.list'], ['host', 'app'], true],
        'add_app' => ['storeApp', 'Add an app to apps.list from a git repo or a folder already in the stack folder. Deploy it afterwards.', self::HOST + [
            'name' => 'App name: a-z, 0-9, dash',
            'type' => 'laravel, ci3, ci4, yii, django, fastapi, flask, streamlit, node, bun or auto',
            'domain' => 'Domain(s), comma separated',
            'source' => 'git or existing',
            'repo' => 'Repo URL (source=git)',
            'branch' => 'Branch (source=git, optional)',
            'folder' => 'Existing folder name (source=existing)',
            'options' => 'Extra apps.list options, e.g. seed=1 (optional)',
        ], ['host', 'name', 'type', 'domain', 'source'], true],
        'exec' => ['exec', 'Run a bash command on the server, in the stack folder (up to 10 minutes). A dangerous command (rm -rf, sudo, docker down, drop database, ...) is refused with needs_confirm and the reasons: show them to the user and repeat with confirm only after the user agrees.', self::HOST + ['command' => 'Bash command', 'confirm' => 'The host alias, to confirm a dangerous command the user approved'], ['host', 'command'], true],
    ];

    public function handle(): int
    {
        ini_set('display_errors', 'stderr'); // stdout carries the protocol and nothing else
        $user = $this->option('user') ? User::where('email', $this->option('user'))->first() : User::first();
        if ($user === null) {
            fwrite(STDERR, "mcp:serve: panel user not found. Register in the panel first, or pass --user=<email>.\n");

            return self::FAILURE;
        }
        Auth::setUser($user);

        while (($line = fgets(STDIN)) !== false) {
            $reply = $this->respond(json_decode($line, true) ?: []);
            if ($reply !== null) {
                fwrite(STDOUT, json_encode($reply, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE)."\n");
            }
        }

        return self::SUCCESS;
    }

    /** One JSON-RPC message in, its reply out (null for a notification). */
    public function respond(array $msg): ?array
    {
        if (! isset($msg['id'])) {
            return null;
        }
        $result = match ($msg['method'] ?? '') {
            'initialize' => [
                'protocolVersion' => $msg['params']['protocolVersion'] ?? '2025-06-18',
                'capabilities' => ['tools' => (object) []],
                'serverInfo' => ['name' => 'server-panel', 'version' => '1.0.0'],
            ],
            'ping' => (object) [],
            'tools/list' => ['tools' => array_map(fn (string $name, array $t) => [
                'name' => $name,
                'description' => $t[1],
                'inputSchema' => [
                    'type' => 'object',
                    'properties' => (object) array_map(fn (string $d) => ['type' => 'string', 'description' => $d], $t[2]),
                    'required' => $t[3],
                ],
                'annotations' => ['readOnlyHint' => ! $t[4]],
            ], array_keys(self::TOOLS), self::TOOLS)],
            'tools/call' => $this->tool((string) ($msg['params']['name'] ?? ''), (array) ($msg['params']['arguments'] ?? [])),
            default => null,
        };

        return ['jsonrpc' => '2.0', 'id' => $msg['id']]
            + ($result === null ? ['error' => ['code' => -32601, 'message' => 'Method not found']] : ['result' => $result]);
    }

    /** [controller, method] of a tool: a plain name is a ServerController method, a pair names its own controller. */
    private static function handler(string $tool): array
    {
        $target = self::TOOLS[$tool][0];

        return is_array($target) ? [app($target[0]), $target[1]] : [app(ServerController::class), $target];
    }

    /** @param array<string, mixed> $args */
    private function tool(string $tool, array $args): array
    {
        $host = (string) ($args['host'] ?? '');
        try {
            [$status, $text] = match (true) {
                ! isset(self::TOOLS[$tool]) => [404, "Unknown tool: {$tool}"],
                // identity (a key path on this computer) is of no use to the model
                $tool === 'list_servers' => [200, $this->json(array_map(fn (array $h) => array_diff_key($h, ['identity' => 0]), array_values(app(SshConfig::class)->hosts())))],
                default => $this->read(app()->call(self::handler($tool), ['request' => Request::create('/', 'POST', $args), 'host' => $host])),
            };
        } catch (ValidationException $e) {
            [$status, $text] = [422, implode("\n", $e->validator->errors()->all())];
        } catch (HttpExceptionInterface $e) {
            [$status, $text] = [$e->getStatusCode(), $e->getMessage()];
        } catch (SshException $e) {
            [$status, $text] = [502, $e->getMessage().($e->needsSecret ? " Open the panel (server {$host}) and save it there; this tool cannot ask for it." : '')];
        } catch (\Throwable $e) {
            [$status, $text] = [500, $e->getMessage()];
        }

        if (self::TOOLS[$tool][4] ?? false) {
            // same list as the panel's own changes (LogActivity); file contents are never kept
            DB::table('activities')->insert([
                'user_id' => Auth::id(),
                'host' => $host,
                'action' => "mcp.{$tool}",
                'detail' => mb_substr($this->json(array_diff_key($args, ['host' => 0, 'content' => 0, 'sha' => 0])), 0, 2000),
                'status' => $status,
                'created_at' => now(),
            ]);
        }

        // ponytail: only the tail of a huge output (docker build logs) is sent; page it if the head is ever needed
        if (strlen($text) > 60000) {
            $text = "[output cut, last part only]\n".mb_strcut($text, -60000);
        }

        return ['content' => [['type' => 'text', 'text' => $text]], 'isError' => $status >= 400];
    }

    /** @return array{int, string} status and text of a controller response */
    private function read(mixed $response): array
    {
        if ($response instanceof StreamedResponse) {
            // deploy / exec stream to the browser: collect instead (the callback also takes the controller's ob_flush)
            $text = '';
            ob_start(function (string $chunk) use (&$text) {
                $text .= $chunk;

                return '';
            });
            try {
                $response->sendContent();
            } finally {
                ob_end_flush();
            }
            $text = trim(preg_replace('/\e\[[0-9;?]*[A-Za-z]/', '', $text));

            return [str_ends_with($text, '[selesai, exit 0]') ? 200 : 500, $text];
        }

        $data = $response->getData(true);

        return [
            ($data['ok'] ?? true) === false ? 500 : $response->getStatusCode(),
            is_string($data['output'] ?? null) ? $data['output'] : $this->json($data),
        ];
    }

    private function json(mixed $data): string
    {
        return json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    }
}
