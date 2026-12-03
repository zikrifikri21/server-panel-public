<?php

namespace App\Http\Controllers;

use App\Services\Notifier;
use App\Services\Ssh;
use App\Services\SshConfig;
use App\Services\SshSecrets;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Inertia\Inertia;
use Inertia\Response;
use Symfony\Component\HttpFoundation\StreamedResponse;

class ServerController extends HostController
{
    private const NAME = '/^[a-z0-9][a-z0-9_-]*$/';

    /** App types stack.sh deploys (its TYPES); keep in sync with add-app.tsx. */
    private const APP_TYPES = ['laravel', 'ci3', 'ci4', 'yii', 'django', 'fastapi', 'flask', 'streamlit', 'node', 'bun'];

    /** Database engines stack.sh runs (DB_ENGINES in stack-kit/lib/db.sh); keep in sync with db-migrate.tsx. */
    private const DB_ENGINES = ['mysql', 'pgsql'];

    /** Commands that only run after the user types the host alias to confirm. */
    /**
     * For every git command that talks to GitHub (clone, pull): never wait for a prompt nobody can answer, and
     * `github_hint` says why GitHub refused this server's key. A key GitHub greets as "Hi owner/repo!" is a deploy key:
     * it opens that one repo only, every other repo answers "Repository not found".
     */
    private const GITHUB_GIT = <<<'BASH'
        export GIT_TERMINAL_PROMPT=0
        export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
        github_hint() {
          local keys who k
          keys=$(ls ~/.ssh/id_ed25519.pub ~/.ssh/id_rsa.pub ~/.ssh/id_ecdsa.pub 2>/dev/null)
          if [ -z "$keys" ]; then
            echo "User $(id -un) di server ini belum punya SSH key. Buat (Terminal, sebagai $(id -un)):"
            echo "  ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C $(id -un)@$(hostname)"
            echo "  cat ~/.ssh/id_ed25519.pub"
            echo "lalu daftarkan isinya di GitHub: https://github.com/settings/keys (semua repo) atau repo > Settings > Deploy keys (satu repo)."
            return
          fi
          who=$($GIT_SSH_COMMAND -T git@github.com 2>&1 | sed -n 's/^Hi \([^!]*\)!.*/\1/p')
          case "$who" in
            */*) echo "SSH key server ini terdaftar di GitHub sebagai DEPLOY KEY repo $who: hanya berlaku untuk repo itu, repo lain dijawab \"Repository not found\"."
                 echo "Agar berlaku untuk semua repo: hapus di https://github.com/$who/settings/keys lalu tambahkan key yang sama di https://github.com/settings/keys"
                 echo "(satu key tidak bisa dipakai di dua tempat), atau tambahkan key ini sebagai deploy key di repo yang mau diambil.";;
            "")  echo "SSH key user $(id -un) belum diterima GitHub. Daftarkan di https://github.com/settings/keys (semua repo) atau repo > Settings > Deploy keys:";;
            *)   echo "GitHub menerima key server ini sebagai akun $who, tapi akun itu tidak punya akses ke repo ini (atau URL repo salah).";;
          esac
          for k in $keys; do echo "  $k"; cat "$k"; done
        }
        BASH;

    /** notify <message>: Discord / Slack incoming webhook in $N (config panel.notify_url); silent when $N is empty. */
    private const NOTIFY = <<<'BASH'
        notify() {
          local m
          [ -n "$N" ] || return 0
          m=$(printf '%s' "$*" | tr -d '\\"\n\r' | cut -c1-500)
          curl -fsS -m 10 -H 'Content-Type: application/json' -d "{\"content\":\"$m\",\"text\":\"$m\"}" "$N" >/dev/null 2>&1 || true
        }
        BASH;

    /**
     * record_deploy <app> [log]: last deployed commit + one deploy-history line "<time> <commit> <log>" (git apps only;
     * log = file name in .panel/logs, the output of that deploy). Needs $D.
     */
    private const RECORD_DEPLOY = <<<'BASH'
        record_deploy() {
          local c
          [ -d "$D/$1/.git" ] || return 0
          c=$(git -c safe.directory='*' -C "$D/$1" rev-parse HEAD 2>/dev/null) || return 0
          mkdir -p "$D/.panel/deployed" "$D/.panel/history"
          echo "$c" > "$D/.panel/deployed/$1"
          echo "$(date +%s) $c ${2:--}" >> "$D/.panel/history/$1"
        }
        BASH;

    /**
     * alert <message> (webhook hook only): NOTIFY's Discord / Slack message, and a signed callback to the panel
     * (P = url, K = webhook secret), which sends it on to WhatsApp / email.
     */
    private const ALERT = <<<'BASH'
        alert() {
          local m body sig
          notify "$*"
          [ -n "$P" ] || return 0
          m=$(printf '%s' "$*" | tr -d '\\"\n\r' | cut -c1-300)
          body="{\"message\":\"$m\"}"
          sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$K" | sed 's/^.* //')
          curl -fsS -m 10 -H 'Content-Type: application/json' -H "X-Panel-Signature: sha256=$sig" -d "$body" "$P" >/dev/null 2>&1 || true
        }
        BASH;

    /**
     * Runs on the server, detached, for a GitHub push webhook: pull the branch the app is on, and when something came in,
     * deploy. Args: stack dir, stack.sh, app, branch, notify url, callback url, secret, log name (.panel/logs).
     */
    private const HOOK_SCRIPT = <<<'BASH'
        D=$1 S=$2 A=$3 B=$4 N=$5 P=$6 K=$7 L=$8
        cd "$D" || exit 1
        g() { git -c safe.directory='*' -C "$A" "$@"; }
        [ "$(g rev-parse --abbrev-ref HEAD)" = "$B" ] || { echo "dilewati: $A sedang di branch $(g rev-parse --abbrev-ref HEAD), push ke $B"; exit 0; }
        old=$(g rev-parse HEAD)
        via=()
        case "$(g remote get-url origin 2>/dev/null)" in https://github.com/*) via=(-c 'url.git@github.com:.insteadOf=https://github.com/');; esac
        g "${via[@]}" pull --ff-only 2>&1 || { echo "pull GAGAL"; github_hint; alert "auto-deploy $A: git pull GAGAL di $(hostname)"; exit 1; }
        [ "$old" = "$(g rev-parse HEAD)" ] && { echo "tidak ada commit baru"; exit 0; }
        "$S" deploy "$A" 2>&1 || { echo "deploy GAGAL"; alert "auto-deploy $A GAGAL di $(hostname) (commit $(g rev-parse --short HEAD)); log: .panel/logs/$L"; exit 1; }
        record_deploy "$A" "$L"
        echo "selesai: $(g log -1 --format='%h %s')"
        BASH;

    private const DANGEROUS = [
        '/\brm\s+(-\S*[rRf]|--recursive|--force)/' => 'rm rekursif / paksa (hapus file)',
        '/\b(mkfs|fdisk|parted|wipefs|sfdisk)\b/' => 'format / partisi disk',
        '/\bdd\b.*\bof=/' => 'dd menulis langsung ke file/device',
        '/>\s*\/dev\/(sd|nvme|vd|xvd)/' => 'menulis langsung ke disk',
        '/\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b/' => 'mematikan / restart server',
        '/\bdocker\s+(compose\s+)?down\b/' => 'menghentikan stack docker',
        '/\bdocker\s+(volume\s+(rm|prune)|system\s+prune|rm\s+-\S*f|rmi\s+-\S*f)/' => 'menghapus container/volume/image docker',
        '/\b(drop\s+(database|table|schema)|truncate\s+table)\b/i' => 'menghapus data database',
        '/\bgit\s+(reset\s+--hard|clean\s+-\S*f|push\s+.*(-f\b|--force))/' => 'git destruktif',
        '/\b(chmod|chown)\s+-\S*R/' => 'mengubah izin/pemilik secara rekursif',
        '/\b(kill|pkill|killall)\b/' => 'mematikan proses',
        '/\bsudo\b|\bsu\s/' => 'menjalankan sebagai root',
        '/:\(\)\s*\{/' => 'fork bomb',
        '/\bcrontab\s+-r\b/' => 'menghapus crontab',
        '/\bstack\.sh\s+(down|adopt)\b/' => 'stack.sh down/adopt',
        '/\bstack\.sh\s+dbmigrate\b/' => 'stack.sh dbmigrate (app berhenti sampai deploy)',
    ];

    public function __construct(SshConfig $config, Ssh $ssh, SshSecrets $secrets, private Notifier $notifier)
    {
        parent::__construct($config, $ssh, $secrets);
    }

    public function index(): Response
    {
        return Inertia::render('servers/index', [
            'hosts' => array_map(fn (array $h) => $this->hostProps($h), array_values($this->config->hosts())),
            'localStackSha' => $this->localStackSha(),
        ]);
    }

    public function show(string $host): Response
    {
        return Inertia::render('servers/show', [
            'host' => $this->hostProps($this->host($host)),
            'localStackSha' => $this->localStackSha(),
            'stackDir' => $this->stackDir($host),
            // the same README.md that "Perbarui" uploads next to stack.sh
            'stackReadme' => @file_get_contents(dirname(config('panel.stack_sh')).'/README.md') ?: null,
            'dangerous' => array_values(self::DANGEROUS),
        ]);
    }

    /** Store a password / key passphrase (until forgotten) after checking it logs in. */
    public function storeSecret(Request $request, string $host): JsonResponse
    {
        $host = $this->host($host);
        $this->secrets->put($host, $request->validate(['secret' => ['required', 'string', 'max:1024']])['secret']);

        try {
            $this->ssh->connect($host['alias']);
        } catch (\Throwable $e) {
            $this->secrets->forget($host);
            throw $e;
        }

        return response()->json(['ok' => true]);
    }

    public function forgetSecret(string $host): JsonResponse
    {
        $this->secrets->forget($this->host($host));

        return response()->json(['ok' => true]);
    }

    /** Resources, stack.sh version, apps.list and containers in one round trip. */
    public function overview(string $host): JsonResponse
    {
        $result = $this->ssh->run($host, $this->prelude($host).<<<'BASH'
            echo @@uptime; uptime -p
            echo @@load; cut -d' ' -f1-3 /proc/loadavg
            echo @@cpus; nproc
            echo @@mem; free -b | awk '/^Mem:/{print $2, $7}'
            echo @@disk; df -B1 --output=size,avail / | tail -1
            echo @@stacksh; [ -f "$S" ] && { kit_sha; echo "$S"; }
            # folders in the stack folder whose git remote is on GitHub (read from .git/config: git need not be installed)
            echo @@github
            for g in "$D"/*/.git/config; do
              [ -f "$g" ] || continue
              u=$(sed -n 's/^[[:space:]]*url[[:space:]]*=[[:space:]]*//p' "$g" | grep -m1 'github\.com')
              [ -n "$u" ] && { d=${g%/.git/config}; printf '%s\t%s\n' "${d##*/}" "$u"; }
            done
            # pulled but not deployed yet: .panel/deployed/<folder> holds the commit of the last deploy (see deploy, gitPull)
            echo @@pending
            if command -v git >/dev/null; then
              for M in "$D"/.panel/deployed/*; do
                [ -f "$M" ] || continue
                n=${M##*/}; old=$(cat "$M"); new=$(git -c safe.directory='*' -C "$D/$n" rev-parse HEAD 2>/dev/null) || continue
                [ "$old" != "$new" ] || continue
                printf '%s\t%s\t%s\t%s\n' "$n" "$(git -c safe.directory='*' -C "$D/$n" rev-list --count "$old..$new" 2>/dev/null)" \
                  "$(git -c safe.directory='*' -C "$D/$n" diff --shortstat "$old" "$new" 2>/dev/null | sed 's/^ *//')" \
                  "$(git -c safe.directory='*' -C "$D/$n" log --format=%s -5 "$old..$new" 2>/dev/null | tr '\t\n' ' \037')"
              done
            fi
            if [ -f "$D/stack.conf" ]; then
              cd "$D"
              echo @@dir; pwd
              echo @@apps; cat apps.list
              echo @@ps; docker compose ps -a --format json 2>/dev/null
              # database moved by `stack.sh dbmigrate`, app not deployed since: docker/dbmigrated/<app> = "<from> <to>"
              echo @@dbpending
              for M in docker/dbmigrated/*; do [ -f "$M" ] && printf '%s %s\n' "${M##*/}" "$(cat "$M")"; done
            fi
            BASH);

        $s = $this->sections($result->output);
        $load = preg_split('/\s+/', $s['load'] ?? '');
        [$memTotal, $memAvail] = array_pad(preg_split('/\s+/', $s['mem'] ?? ''), 2, 0);
        [$diskTotal, $diskAvail] = array_pad(preg_split('/\s+/', $s['disk'] ?? ''), 2, 0);
        [$sha, $path] = array_pad(explode("\n", $s['stacksh'] ?? ''), 2, null);

        return response()->json([
            'resources' => [
                'uptime' => $s['uptime'] ?? null,
                'load' => array_values(array_map('floatval', array_filter($load, 'strlen'))),
                'cpus' => (int) ($s['cpus'] ?? 0),
                'mem_total' => (int) $memTotal,
                'mem_available' => (int) $memAvail,
                'disk_total' => (int) $diskTotal,
                'disk_available' => (int) $diskAvail,
            ],
            'stack_sh' => $sha ? ['sha' => $sha, 'path' => $path] : null,
            'github' => $this->githubRepos($s['github'] ?? ''),
            'pending' => $this->pendingDeploys($s['pending'] ?? ''),
            'db_pending' => $this->pendingDbMoves($s['dbpending'] ?? ''),
            'stack' => isset($s['dir']) ? [
                'dir' => $s['dir'],
                'apps_list' => $s['apps'] ?? '',
                'apps' => $this->parseAppsList($s['apps'] ?? ''),
                'containers' => $this->parseContainers($s['ps'] ?? ''),
            ] : null,
        ]);
    }

    /**
     * Folder name -> https://github.com/<owner>/<repo>. Only owner/repo leave the server: a remote like
     * https://<token>@github.com/... carries a credential that must not reach the browser.
     *
     * @return array<string, string>
     */
    private function githubRepos(string $lines): array
    {
        $repos = [];
        foreach (explode("\n", $lines) as $line) {
            [$folder, $url] = array_pad(explode("\t", trim($line), 2), 2, '');
            if ($folder !== '' && preg_match('~github\.com[:/]+([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/*$~', $url, $m)) {
                $repos[$folder] = "https://github.com/{$m[1]}/{$m[2]}";
            }
        }

        return $repos;
    }

    /**
     * Folder -> what was pulled since its last deploy: commit count, `git diff --shortstat`, up to 5 commit subjects.
     *
     * @return array<string, array{commits: int, stat: string, subjects: list<string>}>
     */
    private function pendingDeploys(string $lines): array
    {
        $pending = [];
        foreach (array_filter(explode("\n", $lines)) as $line) {
            [$folder, $count, $stat, $subjects] = array_pad(explode("\t", $line, 4), 4, '');
            if ($folder !== '') {
                $pending[$folder] = ['commits' => (int) $count, 'stat' => trim($stat), 'subjects' => array_values(array_filter(explode("\x1f", $subjects)))];
            }
        }

        return $pending;
    }

    /**
     * App -> the engines its database moved between (`stack.sh dbmigrate`) while the app still waits for its deploy.
     *
     * @return array<string, array{from: string, to: string}>
     */
    private function pendingDbMoves(string $lines): array
    {
        $moves = [];
        foreach (explode("\n", $lines) as $line) {
            $parts = preg_split('/\s+/', trim($line));
            if (count($parts) === 3) {
                $moves[$parts[0]] = ['from' => $parts[1], 'to' => $parts[2]];
            }
        }

        return $moves;
    }

    /**
     * `stack.sh dbmigrate <app> <engine>`, streamed: the app's database is copied to the other engine (source dumped to
     * backups/ first, and left as it is), engine= is written to apps.list, and the app stays stopped until its deploy.
     */
    public function dbMigrate(Request $request, string $host): StreamedResponse
    {
        $data = $request->validate([
            'app' => ['required', 'string', 'regex:'.self::NAME],
            'to' => ['required', Rule::in(self::DB_ENGINES)],
            'replace' => ['nullable', 'boolean'],
        ]);

        return $this->streamScript($host, $this->prelude($host)
            .'cd "$D" && "$S" dbmigrate '.Ssh::quote($data['app']).' '.$data['to'].(($data['replace'] ?? false) ? ' --replace' : '')." 2>&1\n", 3600);
    }

    /**
     * `git pull --ff-only` in one folder of the stack folder (the GitHub icon). The commit before the pull is kept as
     * "last deployed" when none is recorded yet, so the app shows as having new changes until it is deployed.
     */
    public function gitPull(Request $request, string $host): JsonResponse
    {
        $folder = $request->validate(['folder' => ['required', 'string', 'max:255', 'regex:/^[A-Za-z0-9][A-Za-z0-9._-]*$/']])['folder'];

        return $this->output($this->ssh->run($host, $this->prelude($host).'F='.Ssh::quote($folder)."\n".self::GITHUB_GIT."\n".<<<'BASH'
            cd "$D" || exit 1
            [ -d "$F/.git" ] || { echo "bukan repo git: $F"; exit 1; }
            command -v git >/dev/null || { echo "git belum terpasang di server"; exit 1; }
            g() { git -c safe.directory='*' -C "$F" "$@"; }
            mkdir -p .panel/deployed
            old=$(g rev-parse HEAD) || exit 1
            [ -f ".panel/deployed/$F" ] || echo "$old" > ".panel/deployed/$F"
            # https://github.com/... without a token would ask for a username: pull over SSH with the server's key
            # (registered on GitHub) instead, for this command only; .git/config stays as it is
            via=()
            url=$(g remote get-url origin 2>/dev/null)
            case "$url" in https://github.com/*) via=(-c 'url.git@github.com:.insteadOf=https://github.com/'); echo "remote HTTPS -> pull lewat SSH (git@github.com) dengan key server";; esac
            g "${via[@]}" pull --ff-only 2>&1; rc=$?
            new=$(g rev-parse HEAD)
            if [ $rc != 0 ]; then
              echo; echo "pull GAGAL (exit $rc), tidak ada yang berubah."
              case "$url" in *github.com*) github_hint;; esac
            elif [ "$old" = "$new" ]; then echo "(tidak ada commit baru)"
            else echo; echo "$(g rev-list --count "$old..$new") commit baru:"; g log --format='  %h %s' "$old..$new" | head -20; g diff --stat "$old" "$new" | tail -n 20; fi
            exit $rc
            BASH, 180));
    }

    /** `stack.sh backup <app>`: the app's database to backups/<time>/<db>.sql.gz in the stack folder. */
    public function backup(Request $request, string $host): JsonResponse
    {
        $app = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME]])['app'];

        return $this->output($this->ssh->run($host, $this->prelude($host).'cd "$D" && "$S" backup '.Ssh::quote($app).' 2>&1', 600));
    }

    /**
     * Daily database backup of one app (cron of the ssh user, 02:00): `stack.sh backup <app>`, backups older than 14 days
     * pruned, and copied with rclone when panel.backup_rclone is set. Without `enabled` it only reports; the entry is
     * tagged "# panel-backup:<app>" so it can be found again. Answers {on: bool}.
     */
    public function backupSchedule(Request $request, string $host): JsonResponse
    {
        $data = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME], 'enabled' => ['nullable', 'boolean']]);
        $on = array_key_exists('enabled', $data) && $data['enabled'] !== null ? ($data['enabled'] ? '1' : '0') : '';

        $out = $this->ssh->run($host, $this->prelude($host).'A='.Ssh::quote($data['app']).' ON='.$on.' R='.Ssh::quote((string) config('panel.backup_rclone'))."\n".<<<'BASH'
            command -v crontab >/dev/null || { echo "crontab belum terpasang di server"; exit 2; }
            cd "$D" || exit 1
            tag=" # panel-backup:$A"
            rest=$(crontab -l 2>/dev/null | grep -vE -- "$tag\$" | grep -v '^$')
            if [ "$ON" = 1 ]; then
              mkdir -p .panel
              extra=""; [ -n "$R" ] && extra=" && rclone copy backups $(printf %q "$R") --max-age 48h >>.panel/backup.log 2>&1"
              line="0 2 * * * cd $(printf %q "$D") && $(printf %q "$S") backup $A >>.panel/backup.log 2>&1$extra; find backups -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +$tag"
              { [ -z "$rest" ] || printf '%s\n' "$rest"; echo "$line"; } | crontab - || exit 1
            elif [ "$ON" = 0 ]; then
              { [ -z "$rest" ] || printf '%s\n' "$rest"; } | crontab - || exit 1
            fi
            crontab -l 2>/dev/null | grep -qE -- "$tag\$" && echo ON || echo OFF
            BASH, 30);
        $last = trim((string) collect(explode("\n", trim($out->output)))->last());
        abort_unless($out->successful() && in_array($last, ['ON', 'OFF'], true), 502, trim($out->output));

        return response()->json(['on' => $last === 'ON']);
    }

    /** One health sample (scripts/health.sh): the dashboard's fallback for hosts the terminal-server cannot reach (password). */
    public function health(string $host): JsonResponse
    {
        $out = $this->ssh->run($host, "set -- 1 1\n".file_get_contents(base_path('scripts/health.sh')), 30);
        $data = [];
        foreach (explode("\n", $out->output) as $line) {
            $data += json_decode(trim($line), true) ?: []; // skips a login banner
        }
        abort_unless(isset($data['sample']), 502, trim($out->output) ?: 'tidak ada data');

        return response()->json($data);
    }

    /** `stack.sh test`: HTTP status of every app through the stack's nginx. */
    public function test(string $host): JsonResponse
    {
        return $this->output($this->ssh->run($host, $this->prelude($host).'cd "$D" && "$S" test 2>&1', 60));
    }

    public function logs(Request $request, string $host): JsonResponse
    {
        $service = $request->validate(['service' => ['required', 'string', 'regex:'.self::NAME]])['service'];

        return $this->output($this->ssh->run(
            $host,
            $this->prelude($host).'cd "$D" && docker compose logs --tail=200 --no-color -- '.Ssh::quote($service).' 2>&1',
            60,
        ));
    }

    /** `stack.sh deploy [app]`, streamed. */
    public function deploy(Request $request, string $host): StreamedResponse
    {
        $app = $request->validate(['app' => ['nullable', 'string', 'regex:'.self::NAME]])['app'] ?? null;

        $script = $this->prelude($host).self::RECORD_DEPLOY."\n".'A='.Ssh::quote($app ?? '')."\n".<<<'BASH'
            cd "$D" || exit 1
            mkdir -p .panel/logs; find .panel/logs -type f -mtime +30 -delete 2>/dev/null   # deploy logs are kept 30 days
            L="$(date +%s)-${A:-all}.log"
            "$S" deploy ${A:+"$A"} 2>&1 | tee ".panel/logs/$L"; rc=${PIPESTATUS[0]}
            [ $rc = 0 ] || notify "deploy ${A:-semua app} GAGAL di $(hostname) (exit $rc)"
            # deployed commit + history per git app: the Deploy button turns yellow when a pull brings newer commits
            if [ $rc = 0 ] && command -v git >/dev/null; then
              for a in ${A:-$(grep -vE '^[[:space:]]*(#|$)' apps.list | awk '{print $1}')}; do record_deploy "$a" "$L"; done
            fi
            exit $rc
            BASH;

        return $this->streamScript($host, $script, 1800, 'deploy '.($app ?? 'semua app'));
    }

    /** Output of one past deploy (a `log` from history(), file in .panel/logs), the last 200 KB. */
    public function deployLog(Request $request, string $host): JsonResponse
    {
        $log = $request->validate(['log' => ['required', 'string', 'regex:/^\d{9,}-[a-z0-9_-]+\.log$/']])['log'];
        $out = $this->ssh->run($host, $this->prelude($host).'L='.Ssh::quote($log)."\n".'cd "$D" && tail -c 200000 ".panel/logs/$L" 2>&1 || echo "log tidak ada (dihapus setelah 30 hari)"', 30);

        return $this->output($out);
    }

    /** Deploy history of one app (newest first): [{time, commit, log, subject}], from .panel/history/<app>. */
    public function history(Request $request, string $host): JsonResponse
    {
        $app = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME]])['app'];
        $out = $this->ssh->run($host, $this->prelude($host).'A='.Ssh::quote($app)."\n".<<<'BASH'
            cd "$D" || exit 1
            tail -n 30 ".panel/history/$A" 2>/dev/null | awk '{ a[NR] = $0 } END { for (i = NR; i > 0; i--) print a[i] }' | while read -r t c l; do
              printf '%s %s %s %s\n' "$t" "$c" "${l:--}" "$(git -c safe.directory='*' -C "$A" log -1 --format=%s "$c" 2>/dev/null | head -c 100)"
            done
            BASH, 30);
        $rows = [];
        foreach (explode("\n", $out->output) as $line) {
            if (preg_match('/^(\d{9,}) ([0-9a-f]{40}) (\S+) ?(.*)$/', trim($line), $m)) {
                $rows[] = ['time' => (int) $m[1], 'commit' => $m[2], 'log' => $m[3] === '-' ? null : $m[3], 'subject' => $m[4]]; // skips a login banner
            }
        }

        return response()->json($rows);
    }

    /**
     * Roll an app back to a commit from its deploy history: `git reset --hard <commit>` (refused when the folder has
     * uncommitted changes), then `stack.sh deploy <app>`. A later git pull --ff-only brings the newer commits back.
     */
    public function rollback(Request $request, string $host): StreamedResponse
    {
        $data = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME], 'commit' => ['required', 'regex:/^[0-9a-f]{40}$/']]);

        return $this->streamScript($host, $this->prelude($host).self::RECORD_DEPLOY."\n".'A='.Ssh::quote($data['app']).' C='.$data['commit']."\n".<<<'BASH'
            cd "$D" || exit 1
            grep -qE " $C( |\$)" ".panel/history/$A" 2>/dev/null || { echo "commit $C tidak ada di riwayat deploy $A"; exit 1; }
            g() { git -c safe.directory='*' -C "$A" "$@"; }
            [ -z "$(g status --porcelain --untracked-files=no)" ] || { echo "ada perubahan yang belum di-commit di $A, rollback dibatalkan:"; g status --short --untracked-files=no | head -20; exit 1; }
            echo "rollback $A: $(g rev-parse --short HEAD) -> $(g log -1 --format='%h %s' "$C")"
            g reset --hard "$C" 2>&1 || exit 1
            mkdir -p .panel/logs; L="$(date +%s)-$A.log"
            "$S" deploy "$A" 2>&1 | tee ".panel/logs/$L"; rc=${PIPESTATUS[0]}
            if [ $rc = 0 ]; then record_deploy "$A" "$L"; else notify "rollback $A GAGAL di $(hostname) (exit $rc)"; fi
            exit $rc
            BASH, 1800, 'rollback '.$data['app']);
    }

    /**
     * Take an app out of the stack (`stack.sh unrelease`): containers removed, line removed from apps.list, backup cron
     * dropped. The app folder stays; its database and volumes go too only when empty or small (see stack.sh).
     */
    public function unrelease(Request $request, string $host): StreamedResponse
    {
        $app = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME]])['app'];

        return $this->streamScript($host, $this->prelude($host).'A='.Ssh::quote($app)."\n".<<<'BASH'
            cd "$D" || exit 1
            "$S" unrelease "$A" 2>&1; rc=$?
            [ $rc != 0 ] || { command -v crontab >/dev/null && crontab -l 2>/dev/null | grep -vE -- " # panel-backup:$A\$" | crontab -; } || true
            exit $rc
            BASH, 900, 'unrelease '.$app);
    }

    /** Webhook URL + secret of an app, for GitHub > repo > Settings > Webhooks (shown from the app's context menu). */
    public function webhook(Request $request, string $host): JsonResponse
    {
        $app = $request->validate(['app' => ['required', 'string', 'regex:'.self::NAME]])['app'];
        $this->host($host);

        return response()->json([
            'url' => route('hooks.push', ['host' => $host, 'app' => $app]),
            'secret' => self::webhookSecret($host, $app),
        ]);
    }

    /** Per host+app, derived from APP_KEY (nothing to store); GitHub signs each delivery with it. */
    public static function webhookSecret(string $host, string $app): string
    {
        return hash_hmac('sha256', "webhook/{$host}/{$app}", config('app.key'));
    }

    /**
     * Public endpoint (no login): GitHub push -> pull + deploy that app, detached on the server (GitHub gives up after
     * 10 s). Needs a login the panel has without asking (ssh-agent / key without passphrase): nobody is here to type it.
     */
    public function hook(Request $request, string $host, string $app): JsonResponse
    {
        $sig = 'sha256='.hash_hmac('sha256', $request->getContent(), self::webhookSecret($host, $app));
        abort_unless(hash_equals($sig, (string) $request->header('X-Hub-Signature-256')), 403, 'signature salah');
        abort_unless(preg_match(self::NAME, $app) === 1 && $this->config->find($host) !== null, 404);

        $event = (string) $request->header('X-GitHub-Event');
        if ($event === 'ping') {
            return response()->json(['ok' => true, 'pong' => true]);
        }
        $ref = (string) $request->json('ref');
        if ($event !== 'push' || preg_match('#^refs/heads/([A-Za-z0-9._/-]+)$#', $ref, $m) !== 1) {
            return response()->json(['ok' => true, 'skipped' => 'bukan push ke branch']);
        }

        $script = $this->prelude($host)
            .'A='.Ssh::quote($app).' B='.Ssh::quote($m[1]).' P='.Ssh::quote(route('hooks.failed', ['host' => $host, 'app' => $app])).' K='.Ssh::quote(self::webhookSecret($host, $app))."\n"
            ."cd \"\$D\" && grep -qE \"^\$A[[:space:]]\" apps.list || { echo 'app tidak ada di apps.list'; exit 3; }\n"
            ."mkdir -p .panel/hooks .panel/logs && L=\"\$(date +%s)-\$A.log\" && cat > \".panel/hooks/\$A.sh\" <<'HOOK_EOF'\n"
            .self::GITHUB_GIT."\n".self::RECORD_DEPLOY."\n".self::NOTIFY."\n".self::ALERT."\n".self::HOOK_SCRIPT."\nHOOK_EOF\n"
            .'nohup flock -n ".panel/hooks/$A.lock" bash ".panel/hooks/$A.sh" "$D" "$S" "$A" "$B" "$N" "$P" "$K" "$L" >".panel/logs/$L" 2>&1 </dev/null &'."\n"
            .'echo started';
        try {
            $out = $this->ssh->run($host, $script, 30);
        } catch (\Throwable $e) {
            return response()->json(['ok' => false, 'error' => $e->getMessage()], 503); // password host: nobody here to type it
        }
        abort_unless($out->successful(), $out->exitCode === 3 ? 404 : 502, trim($out->output));

        return response()->json(['ok' => true, 'branch' => $m[1]], 202);
    }

    /** The server's hook script reports a failed auto-deploy (signed with the webhook secret) -> WhatsApp / email. */
    public function hookFailed(Request $request, string $host, string $app): JsonResponse
    {
        $sig = 'sha256='.hash_hmac('sha256', $request->getContent(), self::webhookSecret($host, $app));
        abort_unless(hash_equals($sig, (string) $request->header('X-Panel-Signature')), 403, 'signature salah');
        $message = mb_substr((string) $request->json('message'), 0, 300);
        abort_if($message === '', 422);

        $this->notifier->send("[{$host}/{$app}] {$message}");

        return response()->json(['ok' => true]);
    }

    /**
     * Free-form command in the stack folder, streamed. Dangerous commands answer 409 with the reasons
     * until the request repeats them with confirm = host alias.
     */
    public function exec(Request $request, string $host): StreamedResponse|JsonResponse
    {
        $data = $request->validate([
            'command' => ['required', 'string', 'max:4000'],
            'confirm' => ['nullable', 'string'],
        ]);

        $reasons = $this->dangerReasons($data['command']);
        if ($reasons !== [] && ($data['confirm'] ?? null) !== $host) {
            return response()->json(['needs_confirm' => true, 'reasons' => $reasons], 409);
        }

        return $this->streamScript($host, $this->prelude($host).'cd "$D" 2>/dev/null || cd ~'."\n".$data['command']."\n", 600);
    }

    /**
     * Folders in the stack folder not yet in apps.list, typed like stack.sh's detect_type. For ci3 also the folders nginx
     * must serve as static (`static=`): top-level folders holding css/js/images/fonts, and every `assets` folder under
     * application/ (nginx denies application/ as a whole). Plus the domain suffix the existing apps use.
     */
    public function appCandidates(string $host): JsonResponse
    {
        $out = $this->ssh->run($host, $this->prelude($host).<<<'BASH'
            cd "$D" || exit 1
            listed=$(grep -vE '^[[:space:]]*(#|$)' apps.list 2>/dev/null | awk '{print $1}')
            echo "@@suffix"; grep -vE '^[[:space:]]*(#|$)' apps.list 2>/dev/null | awk '{print $3}' | cut -d, -f1 | grep '\.' | head -1 | cut -d. -f2-
            echo "@@apps"
            for d in */; do
              d=${d%/}
              case "$d" in docker|node_modules|vendor|backups) continue;; esac
              printf '%s\n' "$listed" | grep -qxF "$d" && continue
              v=""; static=""
              # stack.sh's own detection; an older stack.sh without `type` prints its help -> unknown
              t=$("$S" type "$d" 2>/dev/null | head -1)
              case "$t" in ""|*[!a-z0-9]*) t=unknown;; esac
              case "$t" in ci2|ci3) v=$(grep -oE "define\('CI_VERSION', *'[^']+'" "$d/system/core/CodeIgniter.php" | grep -oE '[0-9][0-9.]*' | head -1);; esac
              if [ "$t" = ci3 ]; then
                static=$( {
                  for s in "$d"/*/; do
                    s=${s%/}; case "${s##*/}" in application|system|vendor|node_modules|user_guide|tests|logs|cache) continue;; esac
                    # nginx serves static folders as plain files: one with .php in it would leak source (DB passwords)
                    find "$s" -maxdepth 3 -name '*.php' -print -quit | grep -q . && continue
                    find "$s" -maxdepth 3 -type f \( -iname '*.css' -o -iname '*.js' -o -iname '*.png' -o -iname '*.jp*g' -o -iname '*.gif' \
                      -o -iname '*.svg' -o -iname '*.webp' -o -iname '*.ico' -o -iname '*.woff*' -o -iname '*.ttf' \) -print -quit | grep -q . && echo "$s"
                  done
                  find "$d/application" -type d -name assets -prune 2>/dev/null
                } | sed "s|^$d/||" | sort -u | paste -sd, - )
              fi
              printf '%s\t%s\t%s\t%s\n' "$d" "$t" "$v" "$static"
            done
            BASH, 60)->output;

        $s = $this->sections($out);
        $apps = [];
        foreach (array_filter(explode("\n", $s['apps'] ?? '')) as $row) {
            [$name, $type, $version, $static] = array_pad(explode("\t", $row), 4, '');
            $apps[] = ['name' => $name, 'type' => $type, 'version' => $version, 'static' => $static === '' ? [] : explode(',', $static)];
        }

        return response()->json(['suffix' => $s['suffix'] ?? '', 'apps' => $apps]);
    }

    /**
     * Add an app to the stack: git clone, an uploaded archive, or a folder already there (renamed to `name` when its own
     * name breaks stack.sh's rule, e.g. kasir_sf_botol -> kasir-sf-botol); then a line in apps.list.
     */
    public function storeApp(Request $request, string $host): JsonResponse
    {
        $data = $request->validate([
            // stack.sh's own rule: the name becomes a container hostname, so no underscores
            'name' => ['required', 'string', 'max:40', 'regex:/^[a-z0-9][a-z0-9-]*$/'],
            'folder' => ['required_if:source,existing', 'nullable', 'string', 'max:255', 'regex:/^[A-Za-z0-9][A-Za-z0-9._-]*$/'],
            'type' => ['required', Rule::in([...self::APP_TYPES, 'auto'])],
            'domain' => ['required', 'string', 'max:255', 'regex:/^[a-z0-9.-]+(,[a-z0-9.-]+)*$/'],
            'options' => ['nullable', 'string', 'max:255', 'regex:/^[A-Za-z0-9_=,.\/ -]*$/'],
            'source' => ['required', Rule::in(['git', 'upload', 'existing'])],
            'repo' => ['required_if:source,git', 'nullable', 'string', 'max:500', 'regex:/^(https:\/\/|git@)[^\s\'"]+$/'],
            'branch' => ['nullable', 'string', 'max:100', 'regex:/^[A-Za-z0-9._\/-]+$/'],
            'archive' => ['required_if:source,upload', 'nullable', 'file', 'extensions:zip,gz,tgz'],
        ]);

        $dir = $this->stackDir($host);
        $name = Ssh::quote($data['name']);
        $line = Ssh::quote(trim(sprintf('%-16s %-8s %s %s', $data['name'], $data['type'], $data['domain'], $data['options'] ?? '')));
        $existing = $data['source'] === 'existing';
        $folder = Ssh::quote($data['folder'] ?? '');
        $rename = $existing && $data['folder'] !== $data['name'];
        $guard = 'cd '.Ssh::quote($dir).' || exit 1'."\n"
            .($existing ? "if [ ! -d {$folder} ]; then echo \"folder {$data['folder']} tidak ada di $(pwd)\"; exit 1; fi\n" : '')
            .(! $existing || $rename ? "if [ -e {$name} ]; then echo \"folder {$data['name']} sudah ada di $(pwd)\"; exit 1; fi\n" : '')
            ."if grep -qE '^({$data['name']}".($existing ? '|'.str_replace('.', '\.', $data['folder']) : '').")[[:space:]]' apps.list 2>/dev/null; then echo \"sudah ada di apps.list\"; exit 1; fi\n";

        if ($existing) {
            $fetch = $rename ? "mv -n -- {$folder} {$name} && echo \"folder di-rename: {$data['folder']} -> {$data['name']}\" || exit 1\n" : '';
        } elseif ($data['source'] === 'git') {
            $repo = Ssh::quote($data['repo']);
            // https://github.com/... of a private repo has no credentials on the server: retry over SSH with the server's
            // key, for this command only (the remote stays https; the pull button does the same)
            $fetch = self::GITHUB_GIT."\n"
                .'clone() { git "$@" clone --depth 1 '.(isset($data['branch']) ? '--branch '.Ssh::quote($data['branch']).' ' : '')."-- {$repo} {$name} 2>&1; }\n"
                ."clone || { case {$repo} in https://github.com/*) echo; echo 'HTTPS gagal -> coba lewat SSH (git@github.com) dengan key server'; clone -c 'url.git@github.com:.insteadOf=https://github.com/';; *) false;; esac; }"
                ." || { echo; echo 'clone GAGAL, tidak ada yang berubah.'; case {$repo} in *github.com*) github_hint;; esac; exit 1; }\n";
        } else {
            $file = $request->file('archive');
            $remote = "{$dir}/.panel-upload-".Str::random(12).($file->getClientOriginalExtension() === 'zip' ? '.zip' : '.tar.gz');
            // Refuse to write before the folder/apps.list checks pass.
            $check = $this->ssh->run($host, $guard.'echo ok');
            if (trim($check->output) !== 'ok') {
                return $this->output($check);
            }
            $this->ssh->put($host, $remote, $file->getRealPath());
            $archive = Ssh::quote($remote);
            $fetch = "mkdir {$name}\n"
                ."case {$archive} in\n"
                ."  *.zip) unzip -q {$archive} -d {$name} 2>/dev/null || python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' {$archive} {$name} || { rm -f {$archive}; rmdir {$name}; exit 1; } ;;\n"
                ."  *) tar xzf {$archive} -C {$name} || { rm -f {$archive}; exit 1; } ;;\n"
                ."esac\n"
                ."rm -f {$archive}\n"
                // a zipped folder has one top-level folder inside: lift its contents up
                ."only=\$(ls -A {$name})\n"
                ."if [ \"\$(ls -A {$name} | wc -l)\" = 1 ] && [ -d {$name}/\"\$only\" ]; then\n"
                ."  mv {$name}/\"\$only\" {$name}/.panel-inner && find {$name}/.panel-inner -mindepth 1 -maxdepth 1 -exec mv -t {$name} {} + && rmdir {$name}/.panel-inner\n"
                ."fi\n"
                ."echo \"diekstrak: \$(find {$name} -type f | wc -l) file\"\n";
        }

        return $this->output($this->ssh->run($host, $guard.$fetch
            .'[ -z "$(tail -c1 apps.list 2>/dev/null)" ] || echo >> apps.list'."\n"
            ."echo {$line} >> apps.list\n"
            ."echo \"ditambahkan ke apps.list: \"{$line}\n", 600));
    }

    /** Overwrites apps.list (previous kept as apps.list.bak). */
    public function updateAppsList(Request $request, string $host): JsonResponse
    {
        $content = $request->validate(['content' => ['required', 'string', 'max:20000']])['content'];
        $dir = $this->stackDir($host);

        $this->ssh->put($host, "{$dir}/apps.list.tmp", $this->normalize($content), isData: true);

        return $this->output($this->ssh->run($host, 'cd '.Ssh::quote($dir).' && cp -f apps.list apps.list.bak && mv -f apps.list.tmp apps.list && echo "apps.list disimpan"'));
    }

    /** Copies the local stack.sh to every selected host (previous version kept as stack.sh.bak). */
    public function uploadStackSh(Request $request): JsonResponse
    {
        $aliases = $request->validate([
            'hosts' => ['required', 'array', 'min:1'],
            'hosts.*' => ['string', 'distinct'],
        ])['hosts'];
        $path = config('panel.stack_sh');
        abort_unless(is_file($path), 422, "stack.sh lokal tidak ditemukan: {$path}");
        $content = $this->normalize(file_get_contents($path));
        $local = $this->localStackSha();

        $results = [];
        foreach ($aliases as $alias) {
            try {
                $target = trim($this->ssh->run($alias, $this->prelude($alias).'mkdir -p "$(dirname "$S")" && echo "$S"')->output);
                // lib/ and templates/ first: the new stack.sh never runs without the modules it sources
                $extras = $this->uploadKitFiles($alias, dirname($target), dirname($path));
                $this->ssh->put($alias, "{$target}.tmp", $content, isData: true);
                $q = Ssh::quote($target);
                $sha = trim($this->ssh->run($alias, $this->prelude($alias)."S={$q}\n".'[ ! -f "$S" ] || cp -f "$S" "$S.bak"; chmod +x "$S.tmp" && mv -f "$S.tmp" "$S" && kit_sha')->output);
                $results[] = [
                    'host' => $alias,
                    'ok' => $sha === $local,
                    'message' => ($sha === $local ? $target : "hash beda: {$sha}").($extras ? " (+{$extras} file kit)" : ''),
                ];
            } catch (\Throwable $e) {
                $results[] = ['host' => $alias, 'ok' => false, 'message' => $e->getMessage()];
            }
        }

        return response()->json(['results' => $results]);
    }

    /** Health of stack.sh on the server: where it is, same as local, executable, CRLF, syntax, on PATH. */
    public function stackShStatus(string $host): JsonResponse
    {
        $s = $this->sections($this->ssh->run($host, $this->prelude($host).<<<'BASH'
            echo @@path; echo "$S"
            echo @@exists; [ -f "$S" ] && echo yes
            echo @@executable; [ -x "$S" ] && echo yes
            echo @@crlf; [ -f "$S" ] && tr -cd '\r' < "$S" | wc -c
            echo @@syntax; [ -f "$S" ] && { bash -n "$S" 2>&1 && echo ok; }
            echo @@inpath; { command -v stack.sh || grep -qF "$(dirname "$S")" "$HOME/.bashrc"; } >/dev/null 2>&1 && echo yes
            echo @@sha; [ -f "$S" ] && kit_sha
            echo @@templates; ls "$(dirname "$S")/templates" 2>/dev/null | wc -l
            BASH)->output);

        return response()->json([
            'path' => $s['path'] ?? null,
            'exists' => ($s['exists'] ?? '') === 'yes',
            'executable' => ($s['executable'] ?? '') === 'yes',
            'crlf_lines' => (int) ($s['crlf'] ?? 0),
            'syntax' => $s['syntax'] ?? '',
            'in_path' => ($s['inpath'] ?? '') === 'yes',
            'sha' => $s['sha'] ?? null,
            'templates' => (int) ($s['templates'] ?? 0),
            'local_sha' => $this->localStackSha(),
            'local_templates' => count(glob(dirname(config('panel.stack_sh')).'/templates/*') ?: []),
        ]);
    }

    /** Fix what usually breaks stack.sh after a copy from Windows: CRLF, lost +x, missing from PATH. */
    public function repairStackSh(string $host): JsonResponse
    {
        return $this->output($this->ssh->run($host, $this->prelude($host).<<<'BASH'
            [ -f "$S" ] || { echo "stack.sh tidak ada di $S — pakai tombol Perbarui untuk mengunggahnya."; exit 1; }
            n=$(tr -cd '\r' < "$S" | wc -c); if [ "$n" -gt 0 ]; then sed -i 's/\r$//' "$S"; echo "CRLF dihapus dari $n baris"; fi
            [ -x "$S" ] || { chmod +x "$S" && echo "chmod +x $S"; }
            if ! command -v stack.sh >/dev/null; then
              dir=$(dirname "$S")
              grep -qF "$dir" "$HOME/.bashrc" 2>/dev/null || { printf '\nexport PATH="%s:$PATH"\n' "$dir" >> "$HOME/.bashrc"; echo "PATH ditambahkan ke ~/.bashrc: $dir"; }
            fi
            if bash -n "$S"; then echo "sintaks OK — stack.sh siap dipakai"; else echo "sintaks masih error (lihat di atas) — perbarui dari stack.sh lokal"; exit 1; fi
            BASH));
    }

    /** README.md, lib/* (the modules stack.sh sources) and templates/* (copied into docker/ only when missing) next to stack.sh. */
    private function uploadKitFiles(string $alias, string $remoteDir, string $localDir): int
    {
        $files = array_filter([$localDir.'/README.md', ...(glob($localDir.'/lib/*') ?: []), ...(glob($localDir.'/templates/*') ?: [])], 'is_file');
        if ($files === []) {
            return 0;
        }

        $this->ssh->run($alias, 'mkdir -p '.Ssh::quote($remoteDir.'/templates').' '.Ssh::quote($remoteDir.'/lib'));
        foreach ($files as $file) {
            $relative = substr($file, strlen($localDir) + 1);
            $this->ssh->put($alias, "{$remoteDir}/{$relative}",$this->normalize(file_get_contents($file)), isData: true);
        }

        return count($files);
    }

    /**
     * @param  array{alias: string, hostname: string, user: string, port: int, identity: string|null}  $host
     * @return array{alias: string, hostname: string, user: string, port: int, auth: string, has_secret: bool}
     */
    private function hostProps(array $host): array
    {
        return [
            'alias' => $host['alias'],
            'hostname' => $host['hostname'],
            'user' => $host['user'],
            'port' => $host['port'],
            'auth' => $host['identity'] !== null ? 'key' : 'password',
            'has_secret' => $this->secrets->has($host),
        ];
    }

    /**
     * Sets $D (stack folder) and $S (stack.sh on the server), and makes a typed `stack.sh ...` work: `bash -lc` is not
     * interactive, so the PATH line in ~/.bashrc never applies here. kit_sha = one hash over stack.sh and its lib/*.sh
     * (C locale: the same file order as localStackSha()).
     */
    private function prelude(string $alias): string
    {
        return 'D='.Ssh::quote($this->stackDir($alias))."\n"
            .'S=$(command -v stack.sh 2>/dev/null || echo "$HOME/stack-kit/stack.sh")'."\n"
            .'stack.sh() { "$S" "$@"; }'."\n"
            .'N='.Ssh::quote((string) config('panel.notify_url'))."\n".self::NOTIFY."\n"
            .'kit_sha() { (LC_ALL=C; cat "$S" "$(dirname "$S")"/lib/*.sh 2>/dev/null) | sha1sum | cut -d\' \' -f1; }'."\n";
    }

    /**
     * @return list<string>
     */
    private function dangerReasons(string $command): array
    {
        return array_values(array_filter(self::DANGEROUS, fn (string $reason, string $pattern) => preg_match($pattern, $command) === 1, ARRAY_FILTER_USE_BOTH));
    }

    /** @param  string|null  $failLabel  when set, a non-zero exit is sent to the Notifier ("<label> GAGAL di <host>") */
    private function streamScript(string $host, string $script, int $timeout, ?string $failLabel = null): StreamedResponse
    {
        // Log in before streaming starts, so a missing password still answers 401 JSON.
        $this->ssh->connect($host);

        return response()->stream(function () use ($host, $script, $timeout, $failLabel) {
            set_time_limit(0);
            $send = function (string $text): void {
                echo $text;
                if (ob_get_level() > 0) {
                    ob_flush();
                }
                flush();
            };

            try {
                // raw: the panel renders it in xterm.js, so colors (stack.sh info/warn, docker progress) show
                $result = $this->ssh->run($host, $script, $timeout, fn (string $chunk) => $send($chunk));
                $send("\n[selesai, exit {$result->exitCode}]\n");
                if ($failLabel && $result->exitCode !== 0) {
                    $this->notifier->send("{$failLabel} GAGAL di {$host} (exit {$result->exitCode})");
                }
            } catch (\Throwable $e) {
                $send("\n[gagal] {$e->getMessage()}\n");
            }
        }, 200, [
            'Content-Type' => 'text/plain; charset=utf-8',
            'Cache-Control' => 'no-cache',
            'X-Accel-Buffering' => 'no',
        ]);
    }

    private function normalize(string $content): string
    {
        $content = str_replace("\r\n", "\n", $content);

        return str_ends_with($content, "\n") ? $content : $content."\n";
    }

    /**
     * @return list<array{name: string, type: string, domain: string, options: string}>
     */
    private function parseAppsList(string $content): array
    {
        $apps = [];
        foreach (explode("\n", $content) as $line) {
            $line = trim(preg_replace('/#.*$/', '', $line));
            if ($line === '') {
                continue;
            }
            $parts = preg_split('/\s+/', $line, 4);
            $apps[] = ['name' => $parts[0], 'type' => $parts[1] ?? '', 'domain' => $parts[2] ?? '', 'options' => $parts[3] ?? ''];
        }

        return $apps;
    }

    /**
     * docker compose prints one JSON object per line (v2.21+) or a single array (older).
     *
     * @return list<array{name: string, service: string, state: string, status: string}>
     */
    private function parseContainers(string $json): array
    {
        $rows = str_starts_with($json, '[')
            ? (json_decode($json, true) ?? [])
            : array_filter(array_map(fn ($line) => json_decode($line, true), explode("\n", $json)));

        return array_values(array_map(fn (array $c) => [
            'name' => $c['Name'] ?? '',
            'service' => $c['Service'] ?? '',
            'state' => $c['State'] ?? '',
            'status' => $c['Status'] ?? '',
        ], $rows));
    }

    /** Hash of the local kit's code: stack.sh + lib/*.sh as uploaded (the server's side is kit_sha in prelude()). */
    private function localStackSha(): ?string
    {
        $path = config('panel.stack_sh');
        if (! is_file($path)) {
            return null;
        }
        $libs = glob(dirname($path).'/lib/*.sh') ?: [];
        sort($libs, SORT_STRING);

        return sha1(implode('', array_map(fn (string $file) => $this->normalize(file_get_contents($file)), [$path, ...$libs])));
    }
}
