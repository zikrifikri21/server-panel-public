<?php

namespace App\Http\Controllers;

use App\Models\Transfer;
use App\Services\Ssh;
use App\Services\SshConfig;
use App\Services\SshException;
use App\Services\SshSecrets;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;
use Inertia\Inertia;
use Inertia\Response;

/**
 * Server-to-server copies: rsync runs inside tmux on the source server, so it keeps going when this
 * panel (or the laptop) is off. The source authenticates to the destination with its own key
 * (~/.ssh/panel_transfer), added to the destination's authorized_keys on first use.
 */
class TransferController extends Controller
{
    private const PATH = '/^\/[^\0]*$/';

    public function __construct(private SshConfig $config, private Ssh $ssh, private SshSecrets $secrets) {}

    public function index(): Response
    {
        return Inertia::render('transfers/index', [
            'hosts' => array_map(fn (array $h) => [
                'alias' => $h['alias'],
                'hostname' => $h['hostname'],
                'user' => $h['user'],
                'port' => $h['port'],
                'auth' => $h['identity'] !== null ? 'key' : 'password',
                'has_secret' => $this->secrets->has($h),
            ], array_values($this->config->hosts())),
            'transfers' => Transfer::latest()->limit(50)->get(),
        ]);
    }

    /** One folder level: folders first, then files. Without a path: the stack folder, else $HOME. */
    public function browse(Request $request, string $host): JsonResponse
    {
        $path = $request->validate(['path' => ['nullable', 'string', 'max:1024', 'regex:'.self::PATH]])['path'] ?? null;
        $info = $this->host($host);
        $start = $path !== null ? Ssh::quote($path) : '"/var/www/'.$info['user'].'"';

        $out = $this->ssh->run($host, 'cd '.$start.' 2>/dev/null || cd "$HOME" || exit 1'."\n"
            .'pwd'."\n"
            ."find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%TY-%Tm-%Td %TH:%TM\\t%m\\t%u:%g\\t%f\\n' 2>/dev/null\n")->output;

        $lines = explode("\n", trim(str_replace("\r", '', $out)));
        $cwd = array_shift($lines);
        $entries = [];
        foreach ($lines as $line) {
            $parts = explode("\t", $line, 6);
            if (count($parts) === 6) {
                $entries[] = ['type' => match ($parts[0]) {
                    'd' => 'dir', 'l' => 'link', default => 'file'
                }, 'size' => (int) $parts[1], 'modified' => $parts[2], 'mode' => $parts[3], 'owner' => $parts[4], 'name' => $parts[5]];
            }
        }
        usort($entries, fn ($a, $b) => [$a['type'] !== 'dir', strtolower($a['name'])] <=> [$b['type'] !== 'dir', strtolower($b['name'])]);

        return response()->json(['path' => $cwd, 'entries' => $entries]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'source_host' => ['required', 'string'],
            'source_path' => ['required', 'string', 'max:1024', 'regex:'.self::PATH, 'not_in:/'],
            'dest_host' => ['required', 'string'],
            'dest_path' => ['required', 'string', 'max:1024', 'regex:'.self::PATH],
        ]);
        $src = $this->host($data['source_host']);
        $dst = $this->host($data['dest_host']);
        $local = $src['alias'] === $dst['alias'];

        $missing = trim($this->ssh->run($src['alias'], 'for t in tmux rsync stdbuf; do command -v $t >/dev/null || echo "$t"; done')->output);
        if ($missing !== '') {
            $this->fail("Belum terpasang di {$src['alias']}: {$missing} (sudo apt install tmux rsync)");
        }

        $rsh = '';
        $target = Ssh::quote(rtrim($data['dest_path'], '/').'/');
        if (! $local) {
            if (trim($this->ssh->run($dst['alias'], 'command -v rsync >/dev/null || echo no')->output) !== '') {
                $this->fail("rsync belum terpasang di {$dst['alias']} (sudo apt install rsync)");
            }
            $this->trust($src['alias'], $dst['alias']);
            $rsh = '-e "ssh -i $HOME/.ssh/panel_transfer -p '.$dst['port'].' -o BatchMode=yes -o StrictHostKeyChecking=accept-new" ';
            $target = Ssh::quote("{$dst['user']}@{$dst['hostname']}:".rtrim($data['dest_path'], '/').'/');
        }

        $transfer = new Transfer([...$data, 'session' => 'panel-xfer-'.Str::lower(Str::random(10))]);
        $home = trim($this->ssh->run($src['alias'], 'mkdir -p "$HOME/.panel-transfers" && echo "$HOME"')->output);
        $script = "{$home}/.panel-transfers/{$transfer->session}.sh";

        // -s: paths with spaces are not split by the remote shell; no trailing "/" on the source = copy the folder itself.
        $this->ssh->put($src['alias'], $script, "#!/bin/bash\n"
            .'LOG="$HOME/.panel-transfers/'.$transfer->session.'.log"'."\n"
            .'rsync -a -s --no-inc-recursive --info=progress2 '.$rsh.'-- '.Ssh::quote(rtrim($data['source_path'], '/')).' '.$target.' 2>&1 | stdbuf -oL tr "\r" "\n" > "$LOG"'."\n"
            .'echo "PANEL_EXIT:${PIPESTATUS[0]}" >> "$LOG"'."\n", isData: true);

        $started = $this->ssh->run($src['alias'], 'tmux new-session -d -s '.$transfer->session.' bash '.Ssh::quote($script).' && echo started');
        if (trim($started->output) !== 'started') {
            $this->fail('tmux gagal dijalankan: '.$started->output);
        }

        $transfer->save();

        return response()->json($transfer, 201);
    }

    /** Refresh progress of the given running transfers from their logs on the source servers. */
    public function poll(Request $request): JsonResponse
    {
        $ids = $request->validate(['ids' => ['required', 'array', 'max:50'], 'ids.*' => ['integer']])['ids'];

        $transfers = Transfer::whereIn('id', $ids)->get()->each(function (Transfer $transfer) {
            if ($transfer->status === 'running') {
                $this->refresh($transfer);
            }
        });

        return response()->json($transfers);
    }

    public function destroy(Transfer $transfer): JsonResponse
    {
        if ($transfer->status === 'running') {
            $this->ssh->run($transfer->source_host, 'tmux kill-session -t '.$transfer->session.' 2>/dev/null; true');
            $transfer->update(['status' => 'cancelled', 'detail' => 'Dibatalkan dari panel']);
        }

        return response()->json($transfer);
    }

    private function refresh(Transfer $transfer): void
    {
        try {
            $out = $this->ssh->run($transfer->source_host, 'tail -n 30 '.$transfer->logPath().' 2>/dev/null'."\n"
                .'echo @@alive; tmux has-session -t '.$transfer->session.' 2>/dev/null && echo yes')->output;
        } catch (SshException $e) {
            $transfer->detail = 'Tidak bisa dicek: '.$e->getMessage();

            return;
        }

        [$log, $alive] = array_pad(explode('@@alive', str_replace("\r", '', $out), 2), 2, '');
        $lines = array_values(array_filter(array_map('trim', explode("\n", $log))));

        foreach (array_reverse($lines) as $line) {
            if (preg_match('/^[\d,.]+\w*\s+(\d+)%\s+(\S+)\s+(\S+)/', $line, $m)) {
                $transfer->progress = (int) $m[1];
                $transfer->detail = $line;
                break;
            }
        }

        $exit = collect($lines)->map(fn ($l) => preg_match('/^PANEL_EXIT:(\d+)$/', $l, $m) ? (int) $m[1] : null)->filter(fn ($v) => $v !== null)->last();
        if ($exit !== null) {
            $transfer->exit_code = $exit;
            // 24 = files vanished while copying (a live folder): the rest arrived, so it is not a failure
            $ok = in_array($exit, [0, 24], true);
            $transfer->status = $ok ? 'done' : 'failed';
            if ($ok) {
                $transfer->progress = 100;
            } else {
                // The 30-line tail is usually all progress; errors printed mid-transfer are buried, so grep the whole log.
                $all = $this->ssh->run($transfer->source_host, 'grep -vE "[0-9]+%|^PANEL_EXIT" '.$transfer->logPath().' 2>/dev/null | tail -n 5')->output;
                $errors = array_filter(array_map('trim', explode("\n", str_replace("\r", '', $all))));
                $transfer->detail = implode(' | ', array_slice($errors, -3)) ?: "rsync exit {$exit}";
            }
        } elseif (! str_contains($alive, 'yes')) {
            $transfer->status = 'failed';
            $transfer->detail = 'Sesi tmux berhenti tanpa status (server restart?)';
        }

        $transfer->save();
    }

    /** Let the source log in to the destination with its panel_transfer key (created on first use). */
    private function trust(string $source, string $dest): void
    {
        $pub = trim($this->ssh->run($source, '[ -f "$HOME/.ssh/panel_transfer" ] || { mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && ssh-keygen -q -t ed25519 -N "" -C "server-panel transfer" -f "$HOME/.ssh/panel_transfer"; }'."\n"
            .'cat "$HOME/.ssh/panel_transfer.pub"')->output);
        if (! preg_match('/^(ssh-ed25519 [A-Za-z0-9+\/=]+) [^\n]*$/', $pub, $m)) {
            $this->fail("Key transfer di {$source} tidak bisa dibuat: {$pub}");
        }

        $q = Ssh::quote($pub);
        $out = $this->ssh->run($dest, 'f="$HOME/.ssh/authorized_keys"'."\n"
            .'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$f" && chmod 600 "$f" || exit 1'."\n"
            // An append onto a file without a final newline glues the key to the previous key's line: split it off.
            ."sed -i 's#\\(.\\)\\({$m[1]}\\)#\\1\\n\\2#' \"\$f\"\n"
            .'[ -z "$(tail -c1 "$f")" ] || echo >> "$f"'."\n"
            ."grep -qxF {$q} \"\$f\" || echo {$q} >> \"\$f\"\n"
            ."grep -qxF {$q} \"\$f\" && echo trusted")->output;

        if (trim($out) !== 'trusted') {
            $this->fail("Key transfer tidak bisa didaftarkan di {$dest}: {$out}");
        }
    }

    /**
     * @return array{alias: string, hostname: string, user: string, port: int, identity: string|null}
     */
    private function host(string $alias): array
    {
        return $this->config->find($alias) ?? $this->fail("Host '{$alias}' tidak ada di ssh config");
    }

    private function fail(string $message): never
    {
        throw ValidationException::withMessages(['transfer' => $message]);
    }
}
