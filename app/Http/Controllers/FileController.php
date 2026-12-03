<?php

namespace App\Http\Controllers;

use App\Services\Ssh;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;
use Symfony\Component\HttpFoundation\HeaderUtils;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Symfony\Component\Mime\MimeTypes;

/**
 * The file card and the code editor of a server (/servers/{host}/files/*): list, read, save, create / rename / delete /
 * extract, move, upload, download. Every path is confined to the stack folder on the server (see HostController::scope()).
 */
class FileController extends HostController
{
    /**
     * Download: one file as is; a folder, or several items, as one .tar.gz made on the server. Streamed, so size is no
     * limit. Paths inside the archive are relative to the items' common parent (same-named files in different folders
     * stay apart). Confined like the file card: inside the stack folder, anywhere for root.
     */
    public function download(Request $request, string $host): StreamedResponse
    {
        // ponytail: paths go in the query string (a plain link downloads), so a few hundred items at most
        $paths = $request->validate([
            'paths' => ['required', 'array', 'min:1', 'max:300'],
            'paths.*' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0\n]*$/'],
        ])['paths'];
        $out = $this->ssh->run($host, $this->scope($host).'set -- '.implode(' ', array_map(Ssh::quote(...), $paths))."\n".<<<'BASH'
            for P in "$@"; do
              F=$(realpath -e -- "$P" 2>/dev/null) || { echo "missing $P"; exit 1; }
              case "$F" in "$R"/?*) ;; *) echo "outside $P"; exit 1;; esac
              if [ -d "$F" ]; then echo "dir - $F"; elif [ -f "$F" ]; then echo "file $(stat -c %s "$F") $F"; else echo "notfile $P"; exit 1; fi
            done
            BASH);
        // the last lines: a login shell may print a banner first
        $lines = array_slice(explode("\n", trim($out->output)), -count($paths));
        $last = end($lines) ?: '';
        abort_if(str_starts_with($last, 'missing '), 404, 'Tidak ada: '.substr($last, 8));
        abort_if(str_starts_with($last, 'outside '), 403, 'Di luar folder stack: '.substr($last, 8));
        abort_if(str_starts_with($last, 'notfile '), 422, 'Bukan file atau folder biasa: '.substr($last, 8));
        $items = [];
        foreach ($lines as $line) {
            abort_unless($out->successful() && preg_match('#^(file|dir) (\d+|-) (/.+)$#', trim($line), $m), 500, trim($out->output));
            $items[$m[3]] = [$m[1], $m[2]];
        }
        // an item inside another selected folder is in the archive already
        $reals = array_keys($items);
        $reals = array_values(array_filter($reals, fn ($p) => ! array_filter($reals, fn ($q) => str_starts_with($p, "{$q}/"))));
        $sftp = $this->ssh->connect($host);
        $stream = function (string $chunk) {
            echo $chunk;
            flush();
        };
        $start = function () use ($sftp) {
            set_time_limit(0);
            while (ob_get_level() > 0) {
                ob_end_flush(); // stream as it arrives, never the whole file in memory
            }
            $sftp->setTimeout(0);
        };

        if (count($reals) === 1 && $items[$reals[0]][0] === 'file') {
            // ?inline=1: the editor's image / video / audio viewer, any size. Range lets a video seek.
            $file = $reals[0];
            $size = (int) $items[$file][1];
            $inline = $request->boolean('inline');
            $headers = [
                'Content-Type' => $inline ? (MimeTypes::getDefault()->getMimeTypes(strtolower(pathinfo($file, PATHINFO_EXTENSION)))[0] ?? 'application/octet-stream') : 'application/octet-stream',
                'Content-Disposition' => HeaderUtils::makeDisposition($inline ? 'inline' : 'attachment', basename($file), 'download'),
                'Accept-Ranges' => 'bytes',
            ];
            [$from, $to, $status] = [0, $size - 1, 200];
            if (preg_match('/^bytes=(\d*)-(\d*)$/', (string) $request->header('Range'), $r)) {
                [$from, $to] = $r[1] === '' ? [$size - (int) $r[2], $size - 1] : [(int) $r[1], $r[2] === '' ? $size - 1 : min((int) $r[2], $size - 1)];
                abort_if($from < 0 || $from > $to, 416);
                [$status, $headers['Content-Range']] = [206, "bytes {$from}-{$to}/{$size}"];
            }

            return response()->stream(function () use ($start, $sftp, $file, $stream, $from, $to, $size) {
                $start();
                if ($size > 0) {
                    $sftp->get($file, $stream, $from, $to - $from + 1);
                }
            }, $status, $headers + ['Content-Length' => max(0, $to - $from + 1)]);
        }

        $common = dirname($reals[0]);
        foreach ($reals as $p) {
            while ($common !== '/' && ! str_starts_with($p, "{$common}/")) {
                $common = dirname($common);
            }
        }
        // "./name": a name starting with "-" is not taken for a tar option
        $names = array_map(fn ($p) => Ssh::quote('./'.substr($p, strlen(rtrim($common, '/')) + 1)), $reals);
        $name = count($reals) === 1 ? basename($reals[0]) : (basename($common) ?: 'server').'-'.count($reals).'-item';

        return response()->streamDownload(function () use ($start, $sftp, $common, $names, $stream) {
            $start();
            // stderr off: phpseclib would mix it into the archive bytes
            $sftp->exec('tar -czf - -C '.Ssh::quote($common).' '.implode(' ', $names).' 2>/dev/null', $stream);
        }, "{$name}.tar.gz", ['Content-Type' => 'application/gzip', 'X-Accel-Buffering' => 'no']);
    }

    /** A file for the code editor: text only, up to 2 MB, inside the stack folder. `sha` guards the later save. */
    public function readFile(Request $request, string $host): JsonResponse
    {
        $path = $this->editablePath($host, $request->validate(['path' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0]*$/']])['path']);
        $content = $this->ssh->connect($host)->get($path);
        abort_if($content === false, 422, "Tidak bisa membaca {$path}");
        abort_if(str_contains(substr($content, 0, 8000), "\0"), 422, 'File biner, tidak bisa diedit di sini');
        // editing a non-UTF-8 file (e.g. latin1) in the browser would corrupt it on save
        abort_unless(mb_check_encoding($content, 'UTF-8'), 422, 'File bukan UTF-8, edit lewat Terminal');

        return response()->json(['path' => $path, 'content' => $content, 'sha' => sha1($content)]);
    }

    /**
     * Save from the code editor. Refused (409) when the file changed since it was opened. Written to a temp file next to
     * it and renamed over, so a dropped connection never leaves half a file; permissions are kept. No .bak next to it:
     * a stray config.php.bak in a static folder would be served as plain text.
     */
    public function writeFile(Request $request, string $host): JsonResponse
    {
        $data = $request->validate([
            'path' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0]*$/'],
            'content' => ['present', 'nullable', 'string', 'max:2097152'],
            'sha' => ['required', 'string', 'size:40'],
        ]);
        $path = $this->editablePath($host, $data['path']);
        $sftp = $this->ssh->connect($host);
        $current = $sftp->get($path);
        if ($current === false || sha1($current) !== $data['sha']) {
            return response()->json(['message' => 'File sudah berubah di server sejak dibuka. Muat ulang dulu (perubahan Anda tetap di editor).', 'conflict' => true], 409);
        }

        $content = $data['content'] ?? '';
        $tmp = $path.'.panel-'.Str::random(8);
        $this->ssh->put($host, $tmp, $content, isData: true);
        $q = Ssh::quote($path);
        $t = Ssh::quote($tmp);
        $result = $this->ssh->run($host, "chmod --reference={$q} {$t} && mv -f {$t} {$q} || { rm -f {$t}; exit 1; }");
        abort_unless($result->successful(), 500, 'Gagal menyimpan: '.$result->output);

        return response()->json(['ok' => true, 'sha' => sha1($content)]);
    }

    /** Real path of an existing regular file inside the stack folder (symlinks resolved on the server), or 403/404. */
    private function editablePath(string $host, string $path): string
    {
        $out = $this->ssh->run($host, $this->scope($host)
            .'F=$(realpath -e -- '.Ssh::quote($path).' 2>/dev/null) || { echo missing; exit 1; }'."\n"
            .<<<'BASH'
            case "$F" in "$R"/?*) ;; *) echo outside; exit 1;; esac
            [ -f "$F" ] || { echo notfile; exit 1; }
            [ "$(stat -c %s "$F")" -le 2097152 ] || { echo toobig; exit 1; }
            echo "$F"
            BASH);
        $line = trim($out->output);
        abort_if($line === 'missing', 404, "Tidak ada: {$path}");
        abort_if($line === 'outside', 403, 'Di luar folder stack — pakai Terminal (host root bebas)');
        abort_if($line === 'notfile', 422, 'Bukan file biasa');
        abort_if($line === 'toobig', 422, 'File lebih dari 2 MB, edit lewat Terminal');
        abort_unless($out->successful() && str_starts_with($line, '/'), 500, $line);

        return $line;
    }

    /**
     * File card actions, all confined to the stack folder on the server (parents resolved, so no `..` or symlink escapes):
     * file / folder = create `name` in paths[0]; rename paths[0] to `name`; delete every path; extract the archive paths[0]
     * into a folder named after it (a single top-level folder inside is lifted up; symlinks pointing outside are removed).
     */
    public function fileOp(Request $request, string $host): JsonResponse
    {
        $data = $request->validate([
            'action' => ['required', Rule::in(['file', 'folder', 'rename', 'delete', 'extract', 'chmod', 'chown'])],
            'recursive' => ['nullable', 'boolean'],
            'paths' => ['required', 'array', 'min:1', 'max:500'],
            'paths.*' => ['string', 'max:1024', 'regex:/^\/[^\0]*$/'],
            'name' => ['required_if:action,file,folder,rename,chmod,chown', 'nullable', 'string', 'max:255', 'not_regex:/[\/\0]/', 'not_in:.,..'],
        ]);
        // chmod: 644 / 0755; chown: user or user:group (names only, never options or numeric tricks)
        $valid = ['chmod' => '/^[0-7]{3,4}$/', 'chown' => '/^[a-z_][a-z0-9_.-]*\$?(:[a-z_][a-z0-9_.-]*\$?)?$/i'];
        if (isset($valid[$data['action']]) && ! preg_match($valid[$data['action']], $data['name'] ?? '')) {
            throw ValidationException::withMessages(['name' => 'Format tidak valid']);
        }
        $paths = in_array($data['action'], ['delete', 'chmod', 'chown'], true) ? $data['paths'] : [$data['paths'][0]];

        return $this->output($this->ssh->run($host, $this->scope($host)
            .'A='.Ssh::quote($data['action'])."\n"
            .'N='.Ssh::quote($data['name'] ?? '')."\n"
            .'REC='.(($data['recursive'] ?? false) ? '-R' : '')."\n"
            .'set -- '.implode(' ', array_map(Ssh::quote(...), $paths))."\n"
            .<<<'BASH'
            # item inside R: its parent resolved (symlinks too), the item itself not (a symlink is renamed/deleted as a link)
            inside() {
              # "/" (any spelling: //, /., ...) never: its basename is "/" or holds one
              local b p; b=$(basename -- "$1"); case "$b" in ""|.|..|*/*) return 1;; esac
              p=$(realpath -e -- "$(dirname -- "$1")" 2>/dev/null) || return 1; [ "$p" != / ] || p=
              case "$p/$b" in "$R"/?*) printf '%s' "$p/$b";; *) return 1;; esac
            }
            case "$A" in
              file|folder)
                D=$(realpath -e -- "$1" 2>/dev/null) && [ -d "$D" ] || { echo "bukan folder: $1"; exit 1; }
                case "$D/" in "$R"/*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
                T="$D/$N"; [ -e "$T" ] || [ -L "$T" ] && { echo "sudah ada: $T"; exit 1; }
                if [ "$A" = file ]; then : > "$T"; else mkdir -- "$T"; fi && echo "dibuat: $T" ;;
              rename)
                F=$(inside "$1") || { echo "di luar $R — pakai Terminal"; exit 1; }
                [ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; exit 1; }
                T="$(dirname -- "$F")/$N"; [ -e "$T" ] || [ -L "$T" ] && { echo "sudah ada: $T"; exit 1; }
                mv -n -- "$F" "$T" && echo "di-rename: $F -> $T" ;;
              delete)
                fail=0
                for x in "$@"; do
                  F=$(inside "$x") || { echo "dilewati (di luar $R): $x"; fail=1; continue; }
                  [ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; continue; }
                  rm -rf -- "$F" && echo "dihapus: $F" || fail=1
                done
                exit $fail ;;
              chmod|chown)
                fail=0
                for x in "$@"; do
                  F=$(inside "$x") || { echo "dilewati (di luar $R): $x"; fail=1; continue; }
                  [ -L "$F" ] && { echo "dilewati (symlink): $F"; continue; }
                  [ -e "$F" ] || { echo "tidak ada: $F"; continue; }
                  $A $REC -- "$N" "$F" && echo "$A $N: $F" || fail=1
                done
                exit $fail ;;
              extract)
                F=$(inside "$1") && [ -f "$F" ] || { echo "bukan file di dalam $R: $1"; exit 1; }
                case "$F" in
                  *.zip) T=${F%.zip};; *.tar.gz) T=${F%.tar.gz};; *.tgz) T=${F%.tgz};; *.tar) T=${F%.tar};;
                  *) echo "bukan arsip (.zip, .tar.gz, .tgz, .tar): $F"; exit 1;;
                esac
                [ -e "$T" ] || [ -L "$T" ] && { echo "folder tujuan sudah ada: $T"; exit 1; }
                mkdir -- "$T" || exit 1
                case "$F" in
                  *.zip) unzip -q -- "$F" -d "$T" 2>/dev/null \
                           || python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$F" "$T" \
                           || { rm -rf -- "$T"; echo "gagal ekstrak (unzip / python3 tidak ada?)"; exit 1; } ;;
                  *.tar) tar -xf "$F" -C "$T" || { rm -rf -- "$T"; exit 1; } ;;
                  *) tar -xzf "$F" -C "$T" || { rm -rf -- "$T"; exit 1; } ;;
                esac
                # ponytail: zip-slip is left to unzip/python/tar (all refuse ../ members); symlinks are checked here
                find "$T" -type l | while IFS= read -r l; do
                  case "$(realpath -m -- "$l")/" in "$R"/*) ;; *) rm -f -- "$l"; echo "symlink ke luar $R dihapus: $l";; esac
                done
                only=$(ls -A -- "$T")
                if [ "$(ls -A -- "$T" | wc -l)" = 1 ] && [ -d "$T/$only" ]; then
                  mv -- "$T/$only" "$T/.panel-inner" && find "$T/.panel-inner" -mindepth 1 -maxdepth 1 -exec mv -t "$T" {} + && rmdir -- "$T/.panel-inner"
                fi
                echo "diekstrak ke $T: $(find "$T" -type f | wc -l) file" ;;
            esac
            BASH, 600));
    }

    /** Move a file/folder into another folder; both must stay inside the stack folder (checked on the server, symlinks resolved). */
    public function move(Request $request, string $host): JsonResponse
    {
        $data = $request->validate([
            'from' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0]*$/'],
            'to' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0]*$/'],
        ]);

        return $this->output($this->ssh->run($host, $this->scope($host)
            .'from='.Ssh::quote($data['from'])."\n"
            // the item itself is not resolved (a symlink moves as a link), its parent and the target are
            .'F="$(realpath -m "$(dirname "$from")")/$(basename "$from")"; T=$(realpath -m '.Ssh::quote($data['to']).')'."\n"
            .<<<'BASH'
            case "$(basename -- "$from")" in ""|.|..|*/*) echo "nama tidak valid"; exit 1;; esac
            case "$F" in "$R"/?*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
            case "$T/" in "$R"/*) ;; *) echo "tujuan di luar $R — pakai Terminal"; exit 1;; esac
            [ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; exit 1; }
            [ -d "$T" ] || { echo "bukan folder: $T"; exit 1; }
            case "$T/" in "$F"/*) echo "tidak bisa memindah folder ke dalam dirinya sendiri"; exit 1;; esac
            if [ -e "$T/$(basename "$F")" ]; then echo "sudah ada: $T/$(basename "$F")"; exit 1; fi
            mv -n -- "$F" "$T/" && echo "dipindah: $F -> $T/"
            BASH));
    }

    /**
     * Files from the computer (the File card's drop area) into a folder inside the stack folder; `paths` are relative to
     * it ("a.txt", "folder/sub/b.png"), so a dropped folder keeps its layout. Without `files` it only checks the paths
     * (the browser sends the whole set first, then the files in batches: PHP takes max_file_uploads files a request).
     * Never overwrites: each file goes to a temp name next to its target and is renamed only when the name is still free.
     */
    public function upload(Request $request, string $host): JsonResponse
    {
        $data = $request->validate([
            'dir' => ['required', 'string', 'max:1024', 'regex:/^\/[^\0\n]*$/'],
            // ponytail: one `set --` line per request, so a few hundred paths each (the browser checks in chunks)
            'paths' => ['required', 'array', 'min:1', 'max:500'],
            'paths.*' => ['required', 'string', 'max:1024'],
            'files' => ['sometimes', 'array', 'max:'.(int) ini_get('max_file_uploads')],
            'files.*' => ['required', 'file'],
        ]);
        $paths = array_values($data['paths']);
        foreach ($paths as $p) {
            $bad = preg_match('#[\0\n\\\\]#', $p) || array_filter(explode('/', $p), fn ($seg) => in_array($seg, ['', '.', '..'], true));
            abort_if($bad, 422, "Nama tidak valid: {$p}");
        }
        abort_if(count(array_unique($paths)) < count($paths), 422, 'Ada dua file dengan path sama');
        $files = array_values($data['files'] ?? []);
        abort_if($files && count($files) !== count($paths), 422, 'Jumlah file dan path tidak sama');

        // every target: free, and (after symlinks in its existing folders) still inside the stack folder
        $check = $this->ssh->run($host, $this->scope($host).'set -- '.implode(' ', array_map(Ssh::quote(...), $paths))."\n"
            .'D=$(realpath -e -- '.Ssh::quote($data['dir']).' 2>/dev/null) && [ -d "$D" ] || { echo "bukan folder: '.addcslashes($data['dir'], '"$`\\').'"; exit 1; }'."\n"
            .<<<'BASH'
            case "$D/" in "$R"/*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
            [ "$D" != / ] || D=
            [ -w "${D:-/}" ] || { echo "tidak bisa menulis ke ${D:-/}"; exit 1; }
            bad=0
            for p; do
              T=$(realpath -m -- "$D/$p")
              case "$T" in "$R"/?*) ;; *) echo "di luar $R: $p"; bad=1; continue;; esac
              if [ -e "$T" ] || [ -L "$D/$p" ]; then echo "sudah ada: $D/$p"; bad=1; continue; fi
              x=$(dirname -- "$T"); while [ ! -e "$x" ]; do x=$(dirname -- "$x"); done
              [ -d "$x" ] || { echo "bukan folder: $x"; bad=1; }
            done
            [ $bad = 0 ] && echo "ok $D"
            BASH);
        $last = trim(collect(explode("\n", trim($check->output)))->last() ?? '');
        if (! $check->successful() || ! str_starts_with($last, 'ok ') || ! $files) {
            return $this->output($check);
        }
        $dir = substr($last, 3);

        $folders = array_unique(array_filter(array_map(fn ($p) => dirname($p) === '.' ? null : "{$dir}/".dirname($p), $paths)));
        if ($folders) {
            $mk = $this->ssh->run($host, 'mkdir -p -- '.implode(' ', array_map(Ssh::quote(...), $folders)).' 2>&1');
            if (! $mk->successful()) {
                return $this->output($mk);
            }
        }
        $moves = [];
        try {
            foreach ($files as $i => $file) {
                $target = "{$dir}/{$paths[$i]}";
                $moves[] = [dirname($target).'/.panel-upload-'.Str::random(12), $target];
                $this->ssh->put($host, end($moves)[0], $file->getRealPath());
            }
        } catch (\Throwable $e) {
            // nothing half-uploaded stays behind
            $this->ssh->run($host, 'rm -f -- '.implode(' ', array_map(fn ($m) => Ssh::quote($m[0]), $moves)));
            throw $e;
        }

        // rename into place; a name taken meanwhile keeps the existing file
        return $this->output($this->ssh->run($host, 'set -- '.implode(' ', array_map(fn ($m) => Ssh::quote($m[0]).' '.Ssh::quote($m[1]), $moves))."\n"
            .<<<'BASH'
            fail=0
            while [ $# -gt 0 ]; do
              if [ -e "$2" ] || [ -L "$2" ]; then rm -f -- "$1"; echo "sudah ada (tidak ditimpa): $2"; fail=1
              elif mv -n -- "$1" "$2"; then chmod 644 -- "$2"; echo "diunggah: $2"
              else rm -f -- "$1"; echo "gagal: $2"; fail=1; fi
              shift 2
            done
            exit $fail
            BASH));
    }

    /**
     * Every file and folder under `path` (default: the stack folder) in one listing, for the editor sidebar: opening and
     * closing folders then costs no request. node_modules, vendor, .git, venvs (and /proc, /sys, /dev, /run) come back
     * unlisted (lazy = 1). Over 20 000 entries only two levels are sent, deeper folders lazy (listed when opened).
     */
    public function tree(Request $request, string $host): JsonResponse
    {
        $path = $request->validate(['path' => ['nullable', 'string', 'max:1024', 'regex:/^\/[^\0]*$/']])['path'] ?? '';
        // no path = the scope folder (stack folder, or $HOME when it is not accessible); root hosts start at the stack folder
        $out = $this->ssh->run($host, $this->scope($host).'P='.Ssh::quote($path)."\n".'[ -n "$P" ] || P=${R:-'.Ssh::quote($this->stackDir($host))."}\n".<<<'BASH'
            D=$(realpath -e -- "$P" 2>/dev/null) && [ -d "$D" ] || { echo "@@error"; echo "bukan folder: $P"; exit 1; }
            case "$D/" in "$R"/*) ;; *) echo "@@error"; echo "di luar $R"; exit 1;; esac
            cd -- "$D" || exit 1
            MAX=20000
            skip() { find . -mindepth 1 "$@" \( -name node_modules -o -name vendor -o -name .git -o -name __pycache__ -o -name .venv -o -name venv \
              -o -path ./proc -o -path ./sys -o -path ./dev -o -path ./run \) -prune -printf '%y\t%s\t%P\tP\n' -o -printf '%y\t%s\t%P\t%d\n' 2>/dev/null; }
            echo "@@root"; pwd
            all=$(skip | head -n $((MAX + 1)))
            if [ "$(printf '%s\n' "$all" | wc -l)" -le $MAX ]; then echo "@@entries"; printf '%s\n' "$all"
            else echo "@@partial"; echo 1; echo "@@entries"; skip -maxdepth 2 | head -n $MAX; fi
            BASH, 60)->output;

        $s = $this->sections($out);
        abort_if(isset($s['error']), 422, trim($s['error'] ?? ''));
        $partial = isset($s['partial']);
        $rows = [];
        foreach (explode("\n", $s['entries'] ?? '') as $line) {
            $f = explode("\t", $line);
            if (count($f) !== 4 || $f[2] === '') {
                continue;
            }
            // lazy: pruned, or (partial listing) a folder on the last level sent
            $lazy = $f[3] === 'P' || ($partial && $f[0] === 'd' && $f[3] === '2');
            $rows[] = [$f[0] === 'd' ? 'dir' : ($f[0] === 'l' ? 'link' : 'file'), (int) $f[1], $f[2], $lazy ? 1 : 0];
        }

        return response()->json(['root' => trim($s['root'] ?? $path), 'partial' => $partial, 'entries' => $rows]);
    }
}
