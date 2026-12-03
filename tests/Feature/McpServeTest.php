<?php

namespace Tests\Feature;

use App\Console\Commands\McpServe;
use App\Models\User;
use App\Services\Ssh;
use App\Services\SshResult;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Mockery\MockInterface;
use Tests\TestCase;

class McpServeTest extends TestCase
{
    use RefreshDatabase;

    private function rpc(string $method, array $params = []): array
    {
        return app(McpServe::class)->respond(['jsonrpc' => '2.0', 'id' => 1, 'method' => $method, 'params' => $params]);
    }

    public function test_it_serves_the_panel_actions_as_mcp_tools(): void
    {
        $config = sys_get_temp_dir().'/mcp-serve-'.uniqid();
        file_put_contents($config, "Host Prod\n  HostName 203.0.113.10\n  User deployer\n  IdentityFile ~/.ssh/id\n");
        config(['panel.ssh_config' => $config]);
        $this->actingAs(User::factory()->create());
        $this->mock(Ssh::class, function (MockInterface $m) {
            $m->shouldReceive('connect');
            $m->shouldReceive('run')->andReturnUsing(function (string $alias, string $script, int $timeout = 30, ?callable $output = null) {
                $output && $output("\e[32mhalo\e[0m\n");

                return new SshResult(0, 'log line');
            });
        });

        $this->assertSame('server-panel', $this->rpc('initialize', ['protocolVersion' => '2025-03-26'])['result']['serverInfo']['name']);
        $this->assertNull(app(McpServe::class)->respond(['jsonrpc' => '2.0', 'method' => 'notifications/initialized']));
        $this->assertSame(-32601, $this->rpc('resources/list')['error']['code']);

        $tools = collect($this->rpc('tools/list')['result']['tools'])->keyBy('name');
        $this->assertSame(['host', 'command'], $tools['exec']['inputSchema']['required']);
        $this->assertStringStartsWith('{"type":"object","properties":{}', json_encode($tools['list_servers']['inputSchema']));

        $call = fn (string $name, array $args = []) => $this->rpc('tools/call', ['name' => $name, 'arguments' => $args])['result'];

        $servers = $call('list_servers');
        $this->assertStringContainsString('203.0.113.10', $servers['content'][0]['text']);
        $this->assertStringNotContainsString('identity', $servers['content'][0]['text']);

        $this->assertSame(['content' => [['type' => 'text', 'text' => 'log line']], 'isError' => false], $call('logs', ['host' => 'Prod', 'service' => 'nginx']));
        $this->assertTrue($call('logs', ['host' => 'Prod', 'service' => 'bad name;'])['isError']);
        $this->assertTrue($call('logs', ['host' => 'Nope', 'service' => 'nginx'])['isError']);

        // dangerous: refused until confirmed with the host alias; then the stream is collected, colors stripped
        $refused = $call('exec', ['host' => 'Prod', 'command' => 'rm -rf storage']);
        $this->assertTrue($refused['isError']);
        $this->assertStringContainsString('needs_confirm', $refused['content'][0]['text']);
        $done = $call('exec', ['host' => 'Prod', 'command' => 'rm -rf storage', 'confirm' => 'Prod']);
        $this->assertSame("halo\n\n[selesai, exit 0]", $done['content'][0]['text']);
        $this->assertFalse($done['isError']);

        $this->assertDatabaseHas('activities', ['action' => 'mcp.exec', 'host' => 'Prod', 'status' => 409]);
        $this->assertDatabaseHas('activities', ['action' => 'mcp.exec', 'host' => 'Prod', 'status' => 200]);
        $this->assertDatabaseMissing('activities', ['action' => 'mcp.logs']);
    }
}
