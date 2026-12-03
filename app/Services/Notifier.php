<?php

namespace App\Services;

use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Process;

/** "Something failed" messages: WhatsApp (scripts/wa-send.mjs) and email, each only when configured. Never throws. */
class Notifier
{
    public function send(string $text): void
    {
        $this->check($text);
    }

    /**
     * Send and say how each channel went; failures are also reported to the log.
     *
     * @return array{wa: string, mail: string} each "ok", "off" (not configured) or the error
     */
    public function check(string $text): array
    {
        $out = [];
        foreach (['wa' => fn () => $this->whatsapp($text), 'mail' => fn () => $this->mail($text)] as $channel => $send) {
            try {
                $out[$channel] = $send();
                if (! in_array($out[$channel], ['ok', 'off'], true)) {
                    report(new \RuntimeException($out[$channel]));
                }
            } catch (\Throwable $e) {
                $out[$channel] = $e->getMessage();
                report($e);
            }
        }

        return $out;
    }

    /**
     * The panel's own WhatsApp session (storage/app/wa-auth, linked on the Notifikasi page or with `npm run wa:login`).
     * One sender at a time: two processes on one session kick each other, so concurrent notifications queue on a file lock.
     */
    private function whatsapp(string $text): string
    {
        $to = config('panel.wa_to');
        if (! $to) {
            return 'off';
        }
        $lock = fopen(storage_path('app/wa-send.lock'), 'c');
        if ($lock === false || ! flock($lock, LOCK_EX)) {
            return 'WhatsApp: tidak bisa mengunci pengirim';
        }
        try {
            $r = Process::path(base_path())->timeout(120)->run([config('panel.node_bin'), 'scripts/wa-send.mjs', $to, $text]);

            return $r->failed() ? 'WhatsApp: '.trim($r->errorOutput().$r->output()) : 'ok';
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    private function mail(string $text): string
    {
        $to = config('panel.notify_mail');
        if (! $to) {
            return 'off';
        }
        Mail::raw($text, fn ($m) => $m->to($to)->subject('Server panel: '.mb_strimwidth($text, 0, 70, '…')));

        return 'ok';
    }
}
