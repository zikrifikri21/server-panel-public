<?php

namespace App\Services;

/**
 * Starts a Node script that must outlive the request (the WhatsApp QR login lasts minutes). Same technique as
 * TtyController::ensureServer: on Windows through WMI, so the child inherits none of the web server's handles (sockets,
 * pipes) and no console window opens; elsewhere nohup. The script writes its own state files.
 */
class Background
{
    /** @param  list<string>  $args  fixed words only (they are put into a command line) */
    public function node(string $script, array $args, string $log): void
    {
        $node = config('panel.node_bin');
        if (PHP_OS_FAMILY === 'Windows') {
            $cmd = sprintf('"%s" "%s" %s', $node, $script, implode(' ', array_map(fn ($a) => '"'.$a.'"', $args)));
            $ps = sprintf(
                '$ProgressPreference = \'SilentlyContinue\'; '
                ."\$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; "
                ."Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '%s'; CurrentDirectory = '%s'; ProcessStartupInformation = \$si } | Out-Null",
                str_replace("'", "''", $cmd), str_replace("'", "''", base_path())
            );
            exec('powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand '.base64_encode(mb_convert_encoding($ps, 'UTF-16LE', 'UTF-8')).' 2>NUL');
        } else {
            exec('nohup '.escapeshellarg($node).' '.escapeshellarg($script).' '.implode(' ', array_map('escapeshellarg', $args)).' >> '.escapeshellarg($log).' 2>&1 < /dev/null &');
        }
    }
}
