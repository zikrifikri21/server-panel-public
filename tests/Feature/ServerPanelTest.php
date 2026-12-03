<?php

namespace Tests\Feature;

use App\Http\Controllers\ServerController;
use App\Models\User;
use App\Services\Notifier;
use App\Services\Ssh;
use App\Services\SshConfig;
use App\Services\SshException;
use App\Services\SshResult;
use App\Services\SshSecrets;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Testing\TestResponse;
use Mockery\MockInterface;
use Tests\TestCase;

class ServerPanelTest extends TestCase
{
    use RefreshDatabase;

    private string $dir;

    /** @var list<string> every script passed to Ssh::run() by fakeSsh() */
    private array $scripts = [];

    protected function setUp(): void
    {
        parent::setUp();

        $this->dir = sys_get_temp_dir().'/panel-test-'.uniqid();
        mkdir($this->dir.'/.ssh', 0777, true);
        file_put_contents($this->dir.'/.ssh/config', <<<'CFG'
            Host *
              ServerAliveInterval 30
            # komentar
            Host Prod web2
              HostName 203.0.113.10
              User deployer
              IdentityFile ~/.ssh/id_ed25519
            Host Old
              HostName=198.51.100.20
              Port 5566
              User portal
            CFG);
        config(['panel.ssh_config' => $this->dir.'/.ssh/config', 'panel.stack_sh' => $this->dir.'/stack.sh']);

        $this->actingAs(User::factory()->create());
    }

    private function fakeSsh(string $output = '', int $exit = 0): MockInterface
    {
        return $this->mock(Ssh::class, function (MockInterface $m) use ($output, $exit) {
            $m->shouldReceive('connect');
            $m->shouldReceive('put');
            $m->shouldReceive('run')->andReturnUsing(function (string $alias, string $script) use ($output, $exit) {
                $this->scripts[] = $script;

                return new SshResult($exit, $output);
            });
        });
    }

    public function test_ssh_config_lists_concrete_hosts_with_their_settings(): void
    {
        $hosts = app(SshConfig::class)->hosts();

        $this->assertSame(['Prod', 'web2', 'Old'], array_keys($hosts));
        $this->assertSame('203.0.113.10', $hosts['Prod']['hostname']);
        $this->assertSame($this->dir.'/.ssh/id_ed25519', $hosts['Prod']['identity']);
        $this->assertSame(5566, $hosts['Old']['port']);
        $this->assertNull($hosts['Old']['identity']);
    }

    public function test_hosts_missing_from_ssh_config_are_rejected_without_connecting(): void
    {
        $this->mock(Ssh::class)->shouldNotReceive('run');

        $this->getJson('/servers/evil/overview')->assertNotFound();
    }

    public function test_overview_parses_resources_apps_and_containers(): void
    {
        $this->fakeSsh(implode("\n", [
            '@@uptime', 'up 3 days', '@@load', '0.50 0.40 0.30', '@@cpus', '4',
            '@@mem', '8000 2000', '@@disk', '100000 60000',
            '@@stacksh', 'abc123', '/home/deployer/stack-kit/stack.sh',
            '@@dir', '/var/www/deployer',
            '@@apps', '# komentar', 'shop-new  laravel  shop.example.org  db=shop php=8.4',
            '@@ps', '{"Name":"x-shop-new","Service":"shop-new","State":"running","Status":"Up 2 hours"}',
        ]));

        $this->getJson('/servers/Prod/overview')
            ->assertOk()
            ->assertJsonPath('resources.load', [0.5, 0.4, 0.3])
            ->assertJsonPath('resources.mem_available', 2000)
            ->assertJsonPath('stack_sh.sha', 'abc123')
            ->assertJsonPath('stack.apps.0', ['name' => 'shop-new', 'type' => 'laravel', 'domain' => 'shop.example.org', 'options' => 'db=shop php=8.4'])
            ->assertJsonPath('stack.containers.0.state', 'running');

        $this->assertStringContainsString("D='/var/www/deployer'", $this->scripts[0]);
    }

    public function test_missing_password_answers_401_so_the_ui_can_ask_for_it(): void
    {
        $this->mock(Ssh::class)->shouldReceive('run')->andThrow(new SshException('Server ini login dengan password.', needsSecret: true));

        $this->getJson('/servers/Old/overview')
            ->assertUnauthorized()
            ->assertJsonPath('needs_secret', true);
    }

    public function test_secret_is_kept_until_forgotten(): void
    {
        $this->mock(Ssh::class)->shouldReceive('connect')->once();
        $host = app(SshConfig::class)->find('Old');

        $this->postJson('/servers/Old/secret', ['secret' => 'rahasia'])->assertOk();
        $this->travel(30)->days();
        $this->assertSame('rahasia', app(SshSecrets::class)->get($host));

        $this->deleteJson('/servers/Old/secret')->assertOk();
        $this->assertNull(app(SshSecrets::class)->get($host));
    }

    public function test_unlocked_key_is_stored_with_the_passphrase_and_forgotten_with_it(): void
    {
        $secrets = app(SshSecrets::class);
        $host = app(SshConfig::class)->find('Prod');

        $secrets->storeUnlockedKey($host, 'PEM');
        $this->assertNull($secrets->unlockedKey($host), 'no passphrase entered yet: nothing to attach the key to');

        $secrets->put($host, 'passphrase');
        $secrets->storeUnlockedKey($host, 'PEM');
        $this->assertSame('PEM', $secrets->unlockedKey($host));
        $this->assertSame('passphrase', $secrets->get($host));

        $secrets->forget($host);
        $this->assertNull($secrets->unlockedKey($host));
    }

    public function test_wrong_secret_is_not_kept(): void
    {
        $this->mock(Ssh::class)->shouldReceive('connect')->andThrow(new SshException('Password salah.', needsSecret: true));

        $this->postJson('/servers/Old/secret', ['secret' => 'salah'])->assertUnauthorized();
        $this->assertNull(app(SshSecrets::class)->get(app(SshConfig::class)->find('Old')));
    }

    public function test_dangerous_commands_need_the_host_alias_as_confirmation(): void
    {
        $this->fakeSsh('done');

        $this->postJson('/servers/Prod/exec', ['command' => 'rm -rf shop'])
            ->assertStatus(409)
            ->assertJsonPath('needs_confirm', true);
        $this->postJson('/servers/Prod/exec', ['command' => 'rm -rf shop', 'confirm' => 'web2'])->assertStatus(409);
        $this->assertSame([], $this->scripts);

        $this->postJson('/servers/Prod/exec', ['command' => 'rm -rf shop', 'confirm' => 'Prod'])->assertOk()->streamedContent();
        $this->postJson('/servers/Prod/exec', ['command' => 'docker compose ps'])->assertOk()->streamedContent();
        $this->assertCount(2, $this->scripts);
    }

    public function test_deploy_quotes_the_app_name_and_rejects_shell_syntax(): void
    {
        $this->fakeSsh();

        $this->postJson('/servers/Prod/deploy', ['app' => 'shop-new; rm -rf /'])->assertUnprocessable();
        $this->assertStringContainsString('[selesai, exit 0]', $this->postJson('/servers/Prod/deploy', ['app' => 'shop-new'])->streamedContent());

        $this->assertCount(1, $this->scripts);
        $this->assertStringContainsString("A='shop-new'", $this->scripts[0]);
    }

    public function test_db_migrate_quotes_the_app_and_only_accepts_known_engines(): void
    {
        $this->fakeSsh();

        $this->postJson('/servers/Prod/db-migrate', ['app' => 'shop-new', 'to' => 'oracle'])->assertUnprocessable();
        $this->postJson('/servers/Prod/db-migrate', ['app' => 'shop; rm -rf /', 'to' => 'pgsql'])->assertUnprocessable();
        $this->assertSame([], $this->scripts);

        $this->postJson('/servers/Prod/db-migrate', ['app' => 'shop-new', 'to' => 'pgsql', 'replace' => true])->assertOk()->streamedContent();
        $this->assertStringContainsString('"$S" dbmigrate \'shop-new\' pgsql --replace', $this->scripts[0]);
        // typed in the Terminal it needs the host alias as confirmation, like down / adopt
        $this->postJson('/servers/Prod/exec', ['command' => 'stack.sh dbmigrate shop-new pgsql'])->assertStatus(409);
    }

    public function test_overview_reports_apps_whose_database_moved_and_wait_for_deploy(): void
    {
        $this->fakeSsh(implode("\n", ['@@dir', '/var/www/deployer', '@@apps', 'shop laravel shop.example.org', '@@dbpending', 'shop mysql pgsql']));

        $this->getJson('/servers/Prod/overview')->assertOk()->assertJsonPath('db_pending.shop', ['from' => 'mysql', 'to' => 'pgsql']);
    }

    public function test_local_kit_hash_covers_stack_sh_and_its_lib_modules(): void
    {
        file_put_contents($this->dir.'/stack.sh', "a\n");
        $alone = $this->getJson('/servers')->status();
        mkdir($this->dir.'/lib');
        file_put_contents($this->dir.'/lib/db.sh', "b\r\n");

        $this->mock(Ssh::class, function (MockInterface $m) {
            $m->shouldReceive('run')->andReturn(new SshResult(0, "/home/u/stack-kit/stack.sh\n"), new SshResult(0, sha1("a\nb\n")."\n"));
            $m->shouldReceive('put')->twice(); // lib/db.sh, then stack.sh
        });

        $this->postJson('/stack-sh/upload', ['hosts' => ['Prod']])->assertOk()->assertJsonPath('results.0.ok', true);
        $this->assertSame(200, $alone);
    }

    public function test_add_app_from_git_clones_and_appends_to_apps_list(): void
    {
        $this->fakeSsh('ok');

        $this->postJson('/servers/Prod/apps', [
            'name' => 'shop-new', 'type' => 'laravel', 'domain' => 'shop.example.org', 'options' => 'php=8.4 node=22',
            'source' => 'git', 'repo' => 'https://github.com/acme/shop-new.git', 'branch' => 'main',
        ])->assertOk();

        $this->assertStringContainsString("clone --depth 1 --branch 'main' -- 'https://github.com/acme/shop-new.git' 'shop-new'", $this->scripts[0]);
        $this->assertStringContainsString('shop.example.org php=8.4 node=22', $this->scripts[0]);
        // a literal "\n" (not a newline) once reached the server as a bash syntax error
        $this->assertStringNotContainsString('\n', $this->scripts[0]);

        $this->postJson('/servers/Prod/apps', ['name' => 'x', 'type' => 'laravel', 'domain' => 'x.id', 'source' => 'git', 'repo' => "https://x/y.git'; rm -rf ~; '"])
            ->assertUnprocessable();
    }

    public function test_add_app_from_upload_checks_the_name_before_sending_the_archive(): void
    {
        $ssh = $this->fakeSsh('folder shop-new sudah ada');

        $this->post('/servers/Prod/apps', [
            'name' => 'shop-new', 'type' => 'laravel', 'domain' => 'shop.example.org', 'source' => 'upload',
            'archive' => UploadedFile::fake()->create('shop-new.zip', 10),
        ], ['Accept' => 'application/json'])->assertOk()->assertJsonPath('output', 'folder shop-new sudah ada');

        $ssh->shouldNotHaveReceived('put');
    }

    public function test_upload_stack_sh_sends_the_local_file_with_unix_line_endings(): void
    {
        $content = "#!/bin/bash\necho stack\n";
        file_put_contents($this->dir.'/stack.sh', str_replace("\n", "\r\n", $content));

        $this->mock(Ssh::class, function (MockInterface $m) use ($content) {
            $m->shouldReceive('run')->andReturn(new SshResult(0, "/home/u/stack-kit/stack.sh\n"), new SshResult(0, sha1($content)."\n"));
            $m->shouldReceive('put')->once()->with('Prod', '/home/u/stack-kit/stack.sh.tmp', $content, true);
        });

        $this->postJson('/stack-sh/upload', ['hosts' => ['Prod']])
            ->assertOk()
            ->assertJsonPath('results.0.ok', true);
    }

    private function hook(string $host, string $app, array $payload, string $event = 'push', ?string $secret = null): TestResponse
    {
        $body = json_encode($payload);
        $sig = 'sha256='.hash_hmac('sha256', $body, $secret ?? ServerController::webhookSecret($host, $app));

        return $this->call('POST', "/hooks/{$host}/{$app}", [], [], [], [
            'CONTENT_TYPE' => 'application/json', 'HTTP_X_HUB_SIGNATURE_256' => $sig, 'HTTP_X_GITHUB_EVENT' => $event,
        ], $body);
    }

    public function test_webhook_rejects_a_bad_signature_without_touching_the_server(): void
    {
        $ssh = $this->fakeSsh();

        $this->hook('Prod', 'shop', ['ref' => 'refs/heads/main'], secret: 'wrong')->assertForbidden();

        $ssh->shouldNotHaveReceived('run');
    }

    public function test_webhook_ping_answers_and_other_events_are_skipped(): void
    {
        $ssh = $this->fakeSsh();

        $this->hook('Prod', 'shop', ['zen' => 'x'], 'ping')->assertOk()->assertJsonPath('pong', true);
        $this->hook('Prod', 'shop', ['ref' => 'refs/tags/v1'])->assertOk()->assertJsonPath('skipped', 'bukan push ke branch');

        $ssh->shouldNotHaveReceived('run');
    }

    public function test_webhook_push_starts_a_detached_pull_and_deploy_of_that_branch(): void
    {
        $this->fakeSsh('started');

        $this->hook('Prod', 'shop', ['ref' => 'refs/heads/main'])->assertStatus(202)->assertJsonPath('branch', 'main');

        $this->assertStringContainsString("B='main'", $this->scripts[0]);
        $this->assertStringContainsString('nohup flock -n', $this->scripts[0]);
        $this->assertStringContainsString('pull --ff-only', $this->scripts[0]);
    }

    public function test_backup_schedule_reports_toggles_and_quotes_the_app(): void
    {
        $this->fakeSsh("banner\nON\n");
        config(['panel.backup_rclone' => 's3:bucket/b']);

        $this->getJson('/servers/Prod/backup-schedule?app=shop')->assertOk()->assertJsonPath('on', true);
        $this->postJson('/servers/Prod/backup-schedule', ['app' => 'shop', 'enabled' => false])->assertOk();
        $this->postJson('/servers/Prod/backup-schedule', ['app' => 'shop; rm -rf /', 'enabled' => true])->assertUnprocessable();

        $this->assertStringContainsString("A='shop' ON= R='s3:bucket/b'", $this->scripts[0]);
        $this->assertStringContainsString('ON=0', $this->scripts[1]);
    }

    public function test_failed_deploy_notifies_discord_in_the_script_and_the_notifier_from_the_panel(): void
    {
        config(['panel.notify_url' => 'https://discord.example/api/webhooks/1/x']);
        $this->fakeSsh('', 1);
        $this->mock(Notifier::class)->shouldReceive('send')->once()->with('deploy shop GAGAL di Prod (exit 1)');

        $this->post('/servers/Prod/deploy', ['app' => 'shop'])->assertOk()->streamedContent();

        $this->assertStringContainsString("N='https://discord.example/api/webhooks/1/x'", $this->scripts[0]);
        $this->assertStringContainsString('notify "deploy', $this->scripts[0]);
        $this->assertStringContainsString('tee ".panel/logs/$L"', $this->scripts[0]);
    }

    public function test_successful_deploy_does_not_notify(): void
    {
        $this->fakeSsh('', 0);
        $this->mock(Notifier::class)->shouldNotReceive('send');

        $this->post('/servers/Prod/deploy', ['app' => 'shop'])->assertOk()->streamedContent();
    }

    public function test_hook_failed_needs_the_signature_and_then_notifies(): void
    {
        $body = json_encode(['message' => 'auto-deploy shop GAGAL']);
        $call = fn (string $sig) => $this->call('POST', '/hooks/Prod/shop/failed', [], [], [], ['CONTENT_TYPE' => 'application/json', 'HTTP_X_PANEL_SIGNATURE' => $sig], $body);

        $this->mock(Notifier::class)->shouldReceive('send')->once()->with('[Prod/shop] auto-deploy shop GAGAL');

        $call('sha256=bad')->assertForbidden();
        $call('sha256='.hash_hmac('sha256', $body, ServerController::webhookSecret('Prod', 'shop')))->assertOk();
    }

    public function test_notifier_runs_the_whatsapp_script_without_a_shell_and_only_when_configured(): void
    {
        config(['panel.wa_to' => '6281234567890', 'panel.node_bin' => 'node', 'panel.notify_mail' => null]);
        \Illuminate\Support\Facades\Process::fake();

        app(Notifier::class)->send('deploy "shop" $x GAGAL');

        // an argument list, not a command line: quotes and $ in the text are just text
        \Illuminate\Support\Facades\Process::assertRan(fn ($p) => $p->command === ['node', 'scripts/wa-send.mjs', '6281234567890', 'deploy "shop" $x GAGAL']);

        config(['panel.wa_to' => null]);
        app(Notifier::class)->send('lagi');
        \Illuminate\Support\Facades\Process::assertRanTimes(fn () => true, 1); // still only the first one: WhatsApp off is not even tried
    }

    public function test_notifier_reports_a_failed_whatsapp_send_instead_of_throwing(): void
    {
        config(['panel.wa_to' => '6281234567890', 'panel.node_bin' => 'node', 'panel.notify_mail' => null]);
        \Illuminate\Support\Facades\Process::fake(['*' => \Illuminate\Support\Facades\Process::result('', 'WhatsApp belum ditautkan', 2)]);
        $reported = [];
        $this->app->make(\Illuminate\Contracts\Debug\ExceptionHandler::class)->reportable(function (\RuntimeException $e) use (&$reported) {
            $reported[] = $e->getMessage();

            return false;
        });

        app(Notifier::class)->send('apa saja');

        $this->assertSame(['WhatsApp: WhatsApp belum ditautkan'], $reported);
    }

    public function test_webhook_info_deploy_history_and_rollback_validation(): void
    {
        $a = str_repeat('a', 40);
        $b = str_repeat('b', 40);
        $this->fakeSsh("1700000000 {$a} - first\nbanner\n1700000100 {$b} 1700000100-shop.log second\n");

        $this->getJson('/servers/Prod/webhook?app=shop')->assertOk()
            ->assertJsonPath('secret', ServerController::webhookSecret('Prod', 'shop'))
            ->assertJsonPath('url', url('/hooks/Prod/shop'));
        $this->getJson('/servers/Prod/history?app=shop')->assertOk()->assertJsonCount(2)
            ->assertJsonPath('1.subject', 'second')->assertJsonPath('1.log', '1700000100-shop.log')->assertJsonPath('0.log', null);
        $this->getJson('/servers/Prod/deploy-log?log=1700000100-shop.log')->assertOk();
        $this->getJson('/servers/Prod/deploy-log?log=../../etc/passwd')->assertUnprocessable();
        $this->postJson('/servers/Prod/rollback', ['app' => 'shop', 'commit' => 'not-a-sha'])->assertUnprocessable();
    }
}
