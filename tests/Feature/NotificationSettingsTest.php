<?php

namespace Tests\Feature;

use App\Models\User;
use App\Services\Background;
use App\Services\Notifier;
use App\Services\NotifySettings;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Mockery\MockInterface;
use Tests\TestCase;

class NotificationSettingsTest extends TestCase
{
    use RefreshDatabase;

    private string $dir;

    protected function setUp(): void
    {
        parent::setUp();
        // never the dev's real session or saved targets
        $this->dir = sys_get_temp_dir().'/panel-notify-'.uniqid();
        mkdir($this->dir);
        config(['panel.wa_state' => $this->dir, 'panel.notify_file' => $this->dir.'/notify.json', 'panel.wa_to' => null, 'panel.notify_mail' => null, 'panel.notify_url' => null, 'panel.backup_rclone' => null]);
        $this->actingAs(User::factory()->create());
    }

    public function test_page_needs_login_and_shows_the_current_targets(): void
    {
        auth()->logout();
        $this->get('/settings/notifications')->assertRedirect('/login');

        config(['panel.wa_to' => '08123']);
        $this->actingAs(User::factory()->create())->get('/settings/notifications')
            ->assertOk()->assertInertia(fn ($p) => $p->component('settings/notifications')->where('settings.wa_to', '08123')->where('settings.notify_mail', ''));
    }

    public function test_saving_validates_writes_the_file_and_overrides_env_values(): void
    {
        $ok = ['wa_to' => '0812 3456 7890', 'notify_mail' => 'ops@example.org', 'notify_url' => 'https://discord.com/api/webhooks/1/x', 'backup_rclone' => 's3:bucket/backups'];
        $this->putJson('/settings/notifications', $ok)->assertOk();

        $this->assertSame('0812 3456 7890', config('panel.wa_to'));
        $this->assertSame('s3:bucket/backups', NotifySettings::load()['backup_rclone']);

        // an empty value switches the target off, even if .env had one
        config(['panel.wa_to' => '08999']);
        $this->putJson('/settings/notifications', ['wa_to' => ''])->assertOk();
        $this->assertNull(config('panel.wa_to'));
        $this->assertSame('ops@example.org', config('panel.notify_mail'), 'untouched keys stay');

        foreach ([['wa_to' => 'abc'], ['notify_mail' => 'bukan-email'], ['notify_url' => 'http://insecure.example'], ['backup_rclone' => 's3:b; rm x'], ['backup_rclone' => 'tanpa-titik-dua']] as $bad) {
            $this->putJson('/settings/notifications', $bad)->assertUnprocessable();
        }
    }

    public function test_status_reports_link_state_and_a_fresh_qr_only(): void
    {
        $this->getJson('/settings/notifications/status')->assertOk()->assertJson(['linked' => false, 'me' => null, 'login' => null]);

        file_put_contents($this->dir.'/wa-login.json', json_encode(['state' => 'qr', 'svg' => '<svg/>', 'at' => time()]));
        $this->getJson('/settings/notifications/status')->assertJsonPath('login.state', 'qr');
        file_put_contents($this->dir.'/wa-login.json', json_encode(['state' => 'qr', 'svg' => '<svg/>', 'at' => time() - 600]));
        $this->getJson('/settings/notifications/status')->assertJsonPath('login', null);

        mkdir($this->dir.'/wa-auth');
        file_put_contents($this->dir.'/wa-auth/creds.json', json_encode(['me' => ['id' => '6281234567890:12@s.whatsapp.net']]));
        $this->getJson('/settings/notifications/status')->assertJson(['linked' => true, 'me' => '6281234567890:12@s.whatsapp.net']);
    }

    public function test_connect_starts_one_login_at_a_time_and_disconnect_forgets_the_session(): void
    {
        $this->mock(Background::class, fn (MockInterface $m) => $m->shouldReceive('node')->once()->withArgs(fn ($script, $args) => str_ends_with($script, 'wa-send.mjs') && $args === ['login', '--web']));

        $this->postJson('/settings/notifications/wa/connect')->assertStatus(202);
        // the script reported in: a second click must not start another one
        file_put_contents($this->dir.'/wa-login.json', json_encode(['state' => 'qr', 'svg' => '<svg/>', 'at' => time()]));
        $this->postJson('/settings/notifications/wa/connect')->assertStatus(202);

        mkdir($this->dir.'/wa-auth');
        file_put_contents($this->dir.'/wa-auth/creds.json', '{}');
        $this->postJson('/settings/notifications/wa/disconnect')->assertOk();
        $this->assertDirectoryDoesNotExist($this->dir.'/wa-auth');
        $this->assertFileDoesNotExist($this->dir.'/wa-login.json');
    }

    public function test_test_endpoint_returns_each_channel_result(): void
    {
        $this->mock(Notifier::class)->shouldReceive('check')->once()->andReturn(['wa' => 'ok', 'mail' => 'off']);

        $this->postJson('/settings/notifications/test')->assertOk()->assertExactJson(['wa' => 'ok', 'mail' => 'off']);
    }
}
