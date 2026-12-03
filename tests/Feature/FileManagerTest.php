<?php

namespace Tests\Feature;

use App\Console\Commands\McpServe;
use App\Models\User;
use App\Services\Ssh;
use App\Services\SshResult;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Mockery\MockInterface;
use phpseclib3\Net\SFTP;
use Tests\TestCase;

/**
 * The file card / code editor endpoints (/servers/{host}/files/*) and the MCP tools on top of them: what they validate,
 * what they send to the server, how they answer. Written before moving them out of ServerController, to prove the move
 * changes nothing. The path confinement itself lives in bash on the server (tested against a real server, not here).
 */
class FileManagerTest extends TestCase
{
    use RefreshDatabase;

    /** @var list<string> every script passed to Ssh::run() */
    private array $scripts = [];

    /** @var list<SshResult|string> answers to the next Ssh::run() calls (a string = exit 0 with that output) */
    private array $runs = [];

    private ?SFTP $sftp = null;

    private MockInterface $sshMock;

    protected function setUp(): void
    {
        parent::setUp();
        $config = sys_get_temp_dir().'/files-test-'.uniqid();
        file_put_contents($config, "Host Prod\n  HostName 203.0.113.10\n  User deployer\n  IdentityFile ~/.ssh/id\nHost Root\n  HostName 203.0.113.11\n  User root\n  IdentityFile ~/.ssh/id\n");
        config(['panel.ssh_config' => $config]);
        $this->actingAs(User::factory()->create());

        // ONE mock for the whole test (routes cache their controller, so a later $this->mock() would not reach it);
        // queue() refills what it answers
        $this->sshMock = $this->mock(Ssh::class, function (MockInterface $m) {
            $m->shouldReceive('connect')->andReturnUsing(fn () => $this->sftp);
            $m->shouldReceive('run')->andReturnUsing(function (string $alias, string $script) {
                $this->scripts[] = $script;
                $next = array_shift($this->runs) ?? '';

                return $next instanceof SshResult ? $next : new SshResult(0, $next);
            });
        });
    }

    /** @param  list<SshResult|string>  $runs */
    private function queue(array $runs, ?SFTP $sftp = null): void
    {
        [$this->runs, $this->sftp] = [$runs, $sftp];
    }

    private function sftp(string $path, string|false $content): SFTP
    {
        $s = \Mockery::mock(SFTP::class);
        $s->shouldReceive('get')->with($path)->andReturn($content);

        return $s;
    }

    public function test_tree_lists_entries_and_confines_non_root_hosts_to_the_stack_folder(): void
    {
        $this->queue(["@@root\n/var/www/deployer\n@@entries\nd\t0\tshop\t1\nf\t12\tapps.list\t1\nl\t5\tlnk\tP\n"]);

        $this->getJson('/servers/Prod/files/tree')->assertOk()->assertExactJson([
            'root' => '/var/www/deployer', 'partial' => false,
            'entries' => [['dir', 0, 'shop', 0], ['file', 12, 'apps.list', 0], ['link', 5, 'lnk', 1]],
        ]);
        $this->assertStringStartsWith("R=\$(realpath -m '/var/www/deployer')\n", $this->scripts[0]);
        // no path = the scope folder; a stack folder the user cannot enter falls back to $HOME
        $this->assertStringContainsString('|| R=$(realpath -m "$HOME")', $this->scripts[0]);
        $this->assertStringContainsString("P=''\n[ -n \"\$P\" ] || P=\${R:-'/var/www/deployer'}\n", $this->scripts[0]);
    }

    public function test_tree_of_a_root_host_has_no_confinement_and_reports_errors(): void
    {
        $this->queue(["@@error\nbukan folder: /nope"]);

        $this->getJson('/servers/Root/files/tree?path=/nope')->assertStatus(422)->assertJsonPath('message', 'bukan folder: /nope');
        $this->assertStringStartsWith("R=\n", $this->scripts[0]);
        $this->getJson('/servers/Prod/files/tree?path=relative')->assertUnprocessable();
    }

    public function test_read_file_returns_content_and_a_sha_and_refuses_what_the_editor_cannot_take(): void
    {
        $path = '/var/www/deployer/a.txt';
        $this->queue([$path."\n"], $this->sftp($path, "hello\n"));
        $this->getJson('/servers/Prod/files/read?path='.$path)->assertOk()->assertExactJson(['path' => $path, 'content' => "hello\n", 'sha' => sha1("hello\n")]);

        foreach (['missing' => 404, 'outside' => 403, 'notfile' => 422, 'toobig' => 422] as $line => $status) {
            $this->queue([$line."\n"]);
            $this->getJson('/servers/Prod/files/read?path=/x')->assertStatus($status);
        }
        $this->queue([$path."\n"], $this->sftp($path, "ab\0cd"));
        $this->getJson('/servers/Prod/files/read?path='.$path)->assertStatus(422)->assertJsonPath('message', 'File biner, tidak bisa diedit di sini');
        $this->queue([$path."\n"], $this->sftp($path, "caf\xe9"));
        $this->getJson('/servers/Prod/files/read?path='.$path)->assertStatus(422)->assertJsonPath('message', 'File bukan UTF-8, edit lewat Terminal');
        $this->getJson('/servers/Prod/files/read?path=relative')->assertUnprocessable();
    }

    public function test_write_file_refuses_a_stale_sha_and_saves_through_a_temp_file(): void
    {
        $path = '/var/www/deployer/a.txt';
        $this->queue([$path."\n"], $this->sftp($path, 'old'));
        $this->putJson('/servers/Prod/files/write', ['path' => $path, 'content' => 'new', 'sha' => sha1('different')])
            ->assertStatus(409)->assertJsonPath('conflict', true);

        $this->queue([$path."\n", ''], $this->sftp($path, 'old'));
        $this->sshMock->shouldReceive('put')->once()->withArgs(fn ($host, $tmp, $content, $isData) => $host === 'Prod' && str_starts_with($tmp, $path.'.panel-') && $content === 'new' && $isData === true);
        $this->putJson('/servers/Prod/files/write', ['path' => $path, 'content' => 'new', 'sha' => sha1('old')])
            ->assertOk()->assertExactJson(['ok' => true, 'sha' => sha1('new')]);
        $this->assertStringContainsString('chmod --reference=', end($this->scripts));
        $this->assertStringContainsString("mv -f ", end($this->scripts));

        $this->putJson('/servers/Prod/files/write', ['path' => $path, 'content' => 'x', 'sha' => 'short'])->assertUnprocessable();
        $this->putJson('/servers/Prod/files/write', ['path' => $path, 'sha' => sha1('old')])->assertUnprocessable(); // content must be present
    }

    public function test_file_op_validates_and_quotes_what_it_sends(): void
    {
        $this->queue(["dibuat: /var/www/deployer/shop/new\n", 'ok', 'ok']);

        $this->postJson('/servers/Prod/files/op', ['action' => 'folder', 'paths' => ['/var/www/deployer/shop'], 'name' => 'new'])
            ->assertOk()->assertJson(['ok' => true, 'output' => "dibuat: /var/www/deployer/shop/new\n"]);
        $this->assertStringContainsString("A='folder'\nN='new'\nREC=\nset -- '/var/www/deployer/shop'\n", $this->scripts[0]);

        // delete takes every path; the other actions only the first
        $this->postJson('/servers/Prod/files/op', ['action' => 'delete', 'paths' => ['/a', "/it's"]])->assertOk();
        $this->assertStringContainsString("set -- '/a' '/it'\\''s'\n", $this->scripts[1]);
        $this->postJson('/servers/Prod/files/op', ['action' => 'extract', 'paths' => ['/a.zip', '/b.zip']])->assertOk();
        $this->assertStringContainsString("set -- '/a.zip'\n", $this->scripts[2]);

        foreach ([
            ['action' => 'format', 'paths' => ['/a']],
            ['action' => 'rename', 'paths' => ['/a']],                      // name required
            ['action' => 'rename', 'paths' => ['/a'], 'name' => 'x/y'],     // no separators
            ['action' => 'rename', 'paths' => ['/a'], 'name' => '..'],
            ['action' => 'delete', 'paths' => ['relative']],
            ['action' => 'delete', 'paths' => []],
        ] as $bad) {
            $this->postJson('/servers/Prod/files/op', $bad)->assertUnprocessable();
        }
    }

    public function test_chmod_and_chown_validate_the_value_and_take_every_path(): void
    {
        $this->queue(["ok\n"]);

        $this->postJson('/servers/Prod/files/op', ['action' => 'chmod', 'paths' => ['/a', '/b'], 'name' => '755', 'recursive' => true])->assertOk();
        $this->assertStringContainsString("A='chmod'\nN='755'\nREC=-R\nset -- '/a' '/b'\n", $this->scripts[0]);

        foreach ([['chmod', '999'], ['chmod', '-R'], ['chown', '-h'], ['chown', 'a b'], ['chown', 'x;rm']] as [$action, $name]) {
            $this->postJson('/servers/Prod/files/op', ['action' => $action, 'paths' => ['/a'], 'name' => $name])->assertUnprocessable();
        }
    }

    public function test_move_validates_and_quotes_both_paths(): void
    {
        $this->queue(["dipindah: /a -> /b/\n"]);

        $this->postJson('/servers/Prod/files/move', ['from' => "/var/www/deployer/it's", 'to' => '/var/www/deployer/dest'])->assertOk()->assertJsonPath('ok', true);
        $this->assertStringContainsString("from='/var/www/deployer/it'\\''s'", $this->scripts[0]);
        $this->assertStringContainsString("realpath -m '/var/www/deployer/dest'", $this->scripts[0]);

        $this->postJson('/servers/Prod/files/move', ['from' => 'rel', 'to' => '/b'])->assertUnprocessable();
        $this->postJson('/servers/Prod/files/move', ['from' => '/a'])->assertUnprocessable();
    }

    public function test_upload_checks_names_and_only_checks_when_no_files_come_along(): void
    {
        $dir = '/var/www/deployer/shop';
        $this->queue(["ok {$dir}\n"]);

        // the browser first sends the paths alone: the server answers whether each one is free and inside the stack
        $this->postJson('/servers/Prod/files/upload', ['dir' => $dir, 'paths' => ['a.txt', 'sub/b.png']])->assertOk()->assertJsonPath('ok', true);
        $this->assertStringContainsString("set -- 'a.txt' 'sub/b.png'\n", $this->scripts[0]);

        foreach ([['../x'], ['a//b'], ['./a'], ["a\nb"], ['a\\b'], ['a.txt', 'a.txt']] as $bad) {
            $this->postJson('/servers/Prod/files/upload', ['dir' => $dir, 'paths' => $bad])->assertStatus(422);
        }
        $this->postJson('/servers/Prod/files/upload', ['paths' => ['a.txt']])->assertUnprocessable(); // dir required
    }

    public function test_download_answers_404_403_422_before_streaming_anything(): void
    {
        foreach (['missing /x' => 404, 'outside /x' => 403, 'notfile /x' => 422] as $line => $status) {
            $this->queue([$line."\n"]);
            $this->get('/servers/Prod/files/download?paths[]=/x', ['Accept' => 'application/json'])->assertStatus($status);
        }
        $this->get('/servers/Prod/files/download', ['Accept' => 'application/json'])->assertStatus(422);
    }

    public function test_file_routes_keep_their_names_and_need_login(): void
    {
        foreach (['tree', 'read', 'write', 'op', 'move', 'upload', 'download'] as $name) {
            $this->assertNotNull(app('router')->getRoutes()->getByName("servers.files.{$name}"), "route servers.files.{$name}");
        }
        auth()->logout();
        $this->getJson('/servers/Prod/files/tree')->assertUnauthorized();
    }

    public function test_the_mcp_file_tools_reach_the_same_code(): void
    {
        $path = '/var/www/deployer/a.txt';
        $this->queue([$path."\n"], $this->sftp($path, "hello\n"));
        $call = fn (string $name, array $args) => app(McpServe::class)->respond(['jsonrpc' => '2.0', 'id' => 1, 'method' => 'tools/call', 'params' => ['name' => $name, 'arguments' => $args]])['result'];

        $read = $call('read_file', ['host' => 'Prod', 'path' => $path]);
        $this->assertFalse($read['isError']);
        $this->assertStringContainsString(sha1("hello\n"), $read['content'][0]['text']);
        $this->assertTrue($call('read_file', ['host' => 'Prod', 'path' => 'relative'])['isError']);

        $this->queue([$path."\n", ''], $this->sftp($path, 'hello'));
        $stale = $call('write_file', ['host' => 'Prod', 'path' => $path, 'content' => 'x', 'sha' => sha1('other')]);
        $this->assertTrue($stale['isError']);
        $this->assertStringContainsString('sudah berubah', $stale['content'][0]['text']);
    }
}
