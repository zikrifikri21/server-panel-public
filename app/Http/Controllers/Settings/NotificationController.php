<?php

namespace App\Http\Controllers\Settings;

use App\Http\Controllers\Controller;
use App\Services\Background;
use App\Services\Notifier;
use App\Services\NotifySettings;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\File;
use Inertia\Inertia;
use Inertia\Response;

/** "Notifikasi": where failures are reported (WhatsApp, email, Discord/Slack) and where scheduled backups are copied. */
class NotificationController extends Controller
{
    /** the QR is valid ~1 minute; the login script gives up after 3 */
    private const LOGIN_FRESH = 200;

    public function edit(): Response
    {
        return Inertia::render('settings/notifications', ['settings' => collect(NotifySettings::KEYS)->mapWithKeys(fn ($k) => [$k => (string) config("panel.{$k}")])]);
    }

    /** WhatsApp link state, and the QR while a login is running. */
    public function status(): JsonResponse
    {
        $creds = json_decode((string) @file_get_contents($this->auth().'/creds.json'), true);
        $login = json_decode((string) @file_get_contents($this->loginFile()), true);
        $fresh = is_array($login) && time() - ($login['at'] ?? 0) < self::LOGIN_FRESH;

        return response()->json([
            'linked' => ! empty($creds['me']['id']),
            'me' => $creds['me']['id'] ?? null,
            'login' => $fresh ? $login : null,
        ]);
    }

    public function update(Request $request): JsonResponse
    {
        $data = $request->validate([
            'wa_to' => ['nullable', 'string', 'max:60', 'regex:/^(\+?[0-9][0-9\s\-()]{6,}|[\w.:-]+@(s\.whatsapp\.net|g\.us))$/'],
            'notify_mail' => ['nullable', 'email', 'max:200'],
            'notify_url' => ['nullable', 'url:https', 'max:500'],
            'backup_rclone' => ['nullable', 'string', 'max:200', 'regex:/^[A-Za-z0-9_.-]+:[^\s\'"`$;&|<>\\\\]*$/'],
        ]);
        NotifySettings::save($data);

        return response()->json(['ok' => true]);
    }

    /** Starts the QR login in the background; the page polls status(). */
    public function connect(Background $background): JsonResponse
    {
        $login = json_decode((string) @file_get_contents($this->loginFile()), true);
        $running = is_array($login) && time() - ($login['at'] ?? 0) < self::LOGIN_FRESH && in_array($login['state'] ?? '', ['starting', 'qr'], true);
        if (! $running) {
            @unlink($this->loginFile());
            $background->node(base_path('scripts/wa-send.mjs'), ['login', '--web'], storage_path('logs/wa-login.log'));
        }

        return response()->json(['ok' => true], 202);
    }

    /** Forgets this panel's WhatsApp session (the linked device on the phone is removed from the phone's own list). */
    public function disconnect(): JsonResponse
    {
        File::deleteDirectory($this->auth());
        @unlink($this->loginFile());

        return response()->json(['ok' => true]);
    }

    public function test(Notifier $notifier): JsonResponse
    {
        return response()->json($notifier->check('Tes notifikasi dari Server Panel: kalau pesan ini sampai, pengaturannya sudah benar.'));
    }

    /** scripts/wa-send.mjs keeps its session and login state in storage/app (config only moves it for tests) */
    private function auth(): string
    {
        return (config('panel.wa_state') ?: storage_path('app')).'/wa-auth';
    }

    private function loginFile(): string
    {
        return (config('panel.wa_state') ?: storage_path('app')).'/wa-login.json';
    }
}
