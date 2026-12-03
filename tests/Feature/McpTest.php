<?php

namespace Tests\Feature;

use App\Http\Controllers\McpController;
use Tests\TestCase;

class McpTest extends TestCase
{
    public function test_it_reads_installed_mcp_servers_without_their_tokens()
    {
        $home = sys_get_temp_dir().'/mcp-test-'.uniqid();
        mkdir("$home/.codex", 0777, true);
        file_put_contents("$home/.claude.json", json_encode([
            'mcpServers' => ['github' => ['type' => 'http', 'url' => 'https://api.githubcopilot.com/mcp/?x=1', 'headers' => ['Authorization' => 'Bearer ghp_SECRET']]],
            'projects' => ['D:/app' => ['mcpServers' => ['wa' => ['command' => 'node', 'args' => ['wa.js', '--token', str_repeat('a', 40)], 'env' => ['WA_KEY' => 'SECRET2']]]]],
        ]));
        file_put_contents("$home/.codex/config.toml", "model = \"x\"\n\n[mcp_servers.docs]\ncommand = \"npx\"\nargs = [\"-y\", \"docs-mcp\"]\n\n[mcp_servers.docs.env]\nKEY = \"SECRET3\"\n");

        $providers = collect(McpController::detect($home))->keyBy('name');

        $this->assertSame([
            ['name' => 'github', 'scope' => '', 'transport' => 'http', 'target' => 'https://api.githubcopilot.com/mcp/', 'secrets' => ['Authorization']],
            ['name' => 'wa', 'scope' => 'D:/app', 'transport' => 'stdio', 'target' => 'node wa.js --token ***', 'secrets' => ['WA_KEY']],
        ], $providers['Claude Code']['servers']);
        $this->assertSame('npx -y docs-mcp', $providers['Codex']['servers'][0]['target']);
        $this->assertFalse($providers['Cursor']['found']);
        $this->assertStringNotContainsString('SECRET', json_encode($providers));
    }
}
