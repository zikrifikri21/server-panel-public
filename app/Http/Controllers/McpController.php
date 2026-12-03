<?php

namespace App\Http\Controllers;

use Inertia\Inertia;
use Inertia\Response;

/**
 * "Hubungkan MCP": the MCP servers already set up in the AI tools on this machine, read from each tool's own config
 * file. Read-only. Tokens never leave the file: of env/headers only the names are sent to the page.
 */
class McpController extends Controller
{
    public function __invoke(): Response
    {
        return Inertia::render('mcp', [
            'providers' => self::detect((string) config('panel.home')),
            // the panel itself as an MCP server (app/Console/Commands/McpServe.php)
            'connect' => 'claude mcp add --scope user server-panel -- php "'.base_path('artisan').'" mcp:serve',
        ]);
    }

    /** @return list<array{name: string, file: string, found: bool, servers: list<array<string, mixed>>}> */
    public static function detect(string $home): array
    {
        $appData = match (PHP_OS_FAMILY) {
            'Windows' => "$home/AppData/Roaming",
            'Darwin' => "$home/Library/Application Support",
            default => "$home/.config",
        };
        // provider => [config file, key holding the servers]
        $sources = [
            'Claude Code' => ["$home/.claude.json", 'mcpServers'],
            'Claude Desktop' => ["$appData/Claude/claude_desktop_config.json", 'mcpServers'],
            'Cursor' => ["$home/.cursor/mcp.json", 'mcpServers'],
            'VS Code (Copilot)' => ["$appData/Code/User/mcp.json", 'servers'],
            'Windsurf' => ["$home/.codeium/windsurf/mcp_config.json", 'mcpServers'],
            'Gemini CLI' => ["$home/.gemini/settings.json", 'mcpServers'],
        ];

        $providers = [];
        foreach ($sources as $name => [$file, $key]) {
            // ponytail: plain JSON only; a config with // comments (JSONC) reads as empty. Strip comments if that bites.
            $json = is_file($file) ? json_decode((string) file_get_contents($file), true) : null;
            $servers = [];
            foreach ((array) ($json[$key] ?? []) as $server => $s) {
                $servers[] = self::server((string) $server, (array) $s);
            }
            // Claude Code also keeps servers per project folder
            foreach ((array) ($json['projects'] ?? []) as $project => $p) {
                foreach ((array) ($p[$key] ?? []) as $server => $s) {
                    $servers[] = self::server((string) $server, (array) $s, (string) $project);
                }
            }
            $providers[] = ['name' => $name, 'file' => $file, 'found' => is_file($file), 'servers' => $servers];
        }

        // Codex is TOML: [mcp_servers.<name>] tables.
        // ponytail: regex for command/url/args only, not a TOML parser; swap in one if Codex configs get fancier.
        $file = "$home/.codex/config.toml";
        $servers = [];
        if (is_file($file)) {
            preg_match_all('/^\[mcp_servers\.("?)([^"\].]+)\1\][^\n]*\n(.*?)(?=^\[|\z)/ms', (string) file_get_contents($file), $tables, PREG_SET_ORDER);
            foreach ($tables as [, , $server, $body]) {
                $s = [];
                foreach (['command', 'url'] as $k) {
                    if (preg_match('/^'.$k.'\s*=\s*["\'](.*)["\']\s*$/m', $body, $m)) {
                        $s[$k] = $m[1];
                    }
                }
                if (preg_match('/^args\s*=\s*\[(.*?)\]/ms', $body, $m)) {
                    preg_match_all('/["\']([^"\']*)["\']/', $m[1], $args);
                    $s['args'] = $args[1];
                }
                $servers[] = self::server($server, $s);
            }
        }
        $providers[] = ['name' => 'Codex', 'file' => $file, 'found' => is_file($file), 'servers' => $servers];

        return $providers;
    }

    /** @param array<string, mixed> $s */
    private static function server(string $name, array $s, string $scope = ''): array
    {
        $url = $s['url'] ?? $s['serverUrl'] ?? $s['httpUrl'] ?? null;
        $target = is_string($url)
            ? preg_replace('/\?.*$/', '', $url)
            : trim(($s['command'] ?? '').' '.implode(' ', array_filter((array) ($s['args'] ?? []), is_string(...))));

        return [
            'name' => $name,
            'scope' => $scope,
            'transport' => is_string($url) ? 'http' : 'stdio',
            // a token can also sit in the args (--token ...) or the URL path: anything long and unbroken is masked
            'target' => preg_replace('/[A-Za-z0-9_\-]{32,}/', '***', (string) $target),
            'secrets' => array_map(strval(...), array_keys((array) ($s['env'] ?? []) + (array) ($s['headers'] ?? []))),
        ];
    }
}
