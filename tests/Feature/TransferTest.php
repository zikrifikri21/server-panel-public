<?php

namespace Tests\Feature;

use App\Models\Transfer;
use App\Models\User;
use App\Services\Ssh;
use App\Services\SshResult;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Mockery\MockInterface;
use Tests\TestCase;

class TransferTest extends TestCase
{
    use RefreshDatabase;

    /** @var list<array{string, string}> [alias, script] for every Ssh::run() */
    private array $runs = [];

    /** @var array<string, string> remote path => content for every Ssh::put() */
    private array $puts = [];

    protected function setUp(): void
    {
        parent::setUp();

        $dir = sys_get_temp_dir().'/transfer-test-'.uniqid();
        mkdir($dir);
        file_put_contents($dir.'/config', "Host Prod\n  HostName 203.0.113.10\n  User deployer\nHost Old\n  HostName 198.51.100.20\n  Port 5566\n  User portal\n");
        config(['panel.ssh_config' => $dir.'/config']);

        $this->actingAs(User::factory()->create());
    }

    /**
     * @param  array<string, string>  $replies  first matching substring of the script => output
     */
    private function fakeSsh(array $replies): void
    {
        $this->mock(Ssh::class, function (MockInterface $m) use ($replies) {
            $m->shouldReceive('run')->andReturnUsing(function (string $alias, string $script) use ($replies) {
                $this->runs[] = [$alias, $script];
                foreach ($replies as $needle => $output) {
                    if (str_contains($script, $needle)) {
                        return new SshResult(0, $output);
                    }
                }

                return new SshResult(0, '');
            });
            $m->shouldReceive('put')->andReturnUsing(function (string $alias, string $path, string $content) {
                $this->puts[$path] = $content;
            });
        });
    }

    public function test_transfer_between_servers_trusts_the_source_key_and_starts_rsync_in_tmux(): void
    {
        $pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample server-panel transfer';
        $this->fakeSsh([
            'panel_transfer.pub' => $pub,
            'authorized_keys' => 'trusted
',
            '.panel-transfers" && echo' => "/home/deployer\n",
            'tmux new-session' => "started\n",
        ]);

        $this->postJson('/transfers', [
            'source_host' => 'Prod', 'source_path' => '/var/www/deployer/shop-new/',
            'dest_host' => 'Old', 'dest_path' => '/home/portal/backup',
        ])->assertCreated()->assertJsonPath('status', 'running');

        $transfer = Transfer::sole();
        $authorize = collect($this->runs)->first(fn ($r) => str_contains($r[1], 'authorized_keys'));
        $this->assertSame('Old', $authorize[0]);
        $this->assertStringContainsString("grep -qxF '{$pub}'", $authorize[1]);
        $this->assertStringContainsString('tail -c1', $authorize[1], 'must not glue the key onto a line without a final newline');

        $script = $this->puts["/home/deployer/.panel-transfers/{$transfer->session}.sh"];
        $this->assertStringContainsString('-e "ssh -i $HOME/.ssh/panel_transfer -p 5566 -o BatchMode=yes', $script);
        $this->assertStringContainsString("-- '/var/www/deployer/shop-new' 'portal@198.51.100.20:/home/portal/backup/'", $script);

        $this->assertStringContainsString("tmux new-session -d -s {$transfer->session} bash", end($this->runs)[1]);
    }

    public function test_transfer_on_one_host_copies_locally_without_ssh(): void
    {
        $this->fakeSsh(['.panel-transfers" && echo' => '/home/u', 'tmux new-session' => 'started']);

        $this->postJson('/transfers', ['source_host' => 'Prod', 'source_path' => '/a/b', 'dest_host' => 'Prod', 'dest_path' => '/c'])->assertCreated();

        $script = array_values($this->puts)[0];
        $this->assertStringContainsString("-- '/a/b' '/c/'", $script);
        $this->assertStringNotContainsString('panel_transfer', $script);
    }

    public function test_missing_tools_are_reported_before_anything_starts(): void
    {
        $this->fakeSsh(['for t in tmux rsync stdbuf' => "tmux\n"]);

        $this->postJson('/transfers', ['source_host' => 'Prod', 'source_path' => '/a', 'dest_host' => 'Old', 'dest_path' => '/b'])
            ->assertUnprocessable()
            ->assertJsonPath('errors.transfer.0', fn (string $m) => str_contains($m, 'tmux'));

        $this->assertSame(0, Transfer::count());
        $this->assertSame([], $this->puts);
    }

    public function test_copying_the_root_folder_is_refused(): void
    {
        $this->fakeSsh([]);

        $this->postJson('/transfers', ['source_host' => 'Prod', 'source_path' => '/', 'dest_host' => 'Old', 'dest_path' => '/b'])->assertUnprocessable();
        $this->assertSame([], $this->runs);
    }

    public function test_poll_reads_progress_success_and_failure_from_the_rsync_log(): void
    {
        $running = Transfer::factory()->create();
        $done = Transfer::factory()->create();
        $failed = Transfer::factory()->create();

        $this->fakeSsh([
            $running->session.'.log' => "     1,024   3%  1.00MB/s  0:00:09\n    52,428  45%  1.00MB/s  0:00:05 (xfr#1, to-chk=1/3)\n@@alive\nyes\n",
            $done->session.'.log' => "  99,999 100%  2.00MB/s  0:00:00 (xfr#3, to-chk=0/3)\nPANEL_EXIT:0\n@@alive\n",
            'grep -vE' => "rsync: [sender] link_stat \"/x\" failed: No such file or directory (2)\n",
            $failed->session.'.log' => "rsync: [sender] link_stat \"/x\" failed: No such file or directory (2)\nrsync error: some files could not be transferred (code 23)\nPANEL_EXIT:23\n@@alive\n",
        ]);

        $this->postJson('/transfers/poll', ['ids' => [$running->id, $done->id, $failed->id]])->assertOk();

        $this->assertSame(['running', 45], [$running->fresh()->status, $running->fresh()->progress]);
        $this->assertSame(['done', 100, 0], [$done->fresh()->status, $done->fresh()->progress, $done->fresh()->exit_code]);
        $this->assertSame('failed', $failed->fresh()->status);
        $this->assertStringContainsString('No such file or directory', $failed->fresh()->detail);
    }

    public function test_a_vanished_tmux_session_without_exit_code_is_marked_failed(): void
    {
        $transfer = Transfer::factory()->create();
        $this->fakeSsh([$transfer->session.'.log' => "  10  1%  1kB/s  0:01:00\n@@alive\n"]);

        $this->postJson('/transfers/poll', ['ids' => [$transfer->id]])->assertOk();

        $this->assertSame('failed', $transfer->fresh()->status);
    }

    public function test_cancel_kills_the_tmux_session(): void
    {
        $transfer = Transfer::factory()->create();
        $this->fakeSsh([]);

        $this->deleteJson("/transfers/{$transfer->id}")->assertOk()->assertJsonPath('status', 'cancelled');

        $this->assertSame(['Prod', "tmux kill-session -t {$transfer->session} 2>/dev/null; true"], $this->runs[0]);
    }

    public function test_browse_lists_folders_first(): void
    {
        $this->fakeSsh(['find . -mindepth 1' => "/var/www/deployer\nf\t120\t2026-11-02 10:00\t644\troot:root\tapps.list\nd\t4096\t2026-11-01 09:00\t755\tdeployer:www-data\tshop-new\nd\t4096\t2026-11-01 09:00\t755\tdeployer:www-data\tIndatif\n"]);

        $this->getJson('/servers/Prod/files')
            ->assertOk()
            ->assertJsonPath('path', '/var/www/deployer')
            ->assertJsonPath('entries.*.name', ['Indatif', 'shop-new', 'apps.list'])
            ->assertJsonPath('entries.2.size', 120)
            ->assertJsonPath('entries.2.mode', '644')
            ->assertJsonPath('entries.2.owner', 'root:root');

        $this->getJson('/servers/Prod/files?path='.urlencode('relative/path'))->assertUnprocessable();
    }
}
