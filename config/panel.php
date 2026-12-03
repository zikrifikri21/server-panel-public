<?php

// `php artisan serve` strips HOME from the environment, so fall back to the OS user's home directory.
$home = getenv('USERPROFILE') ?: getenv('HOME')
    ?: (function_exists('posix_getpwuid') ? (posix_getpwuid(posix_geteuid())['dir'] ?? '') : '');

return [
    // Home of the OS user running the panel: ~/.ssh/config, and the AI tools' MCP configs (McpController).
    'home' => $home,

    // Host, User, Port, IdentityFile dibaca dari sini (koneksi lewat phpseclib, bukan ssh.exe).
    'ssh_config' => env('PANEL_SSH_CONFIG', $home.DIRECTORY_SEPARATOR.'.ssh'.DIRECTORY_SEPARATOR.'config'),

    // ssh-agent: key yang sudah di-`ssh-add` dipakai tanpa passphrase. Kosongkan (PANEL_SSH_AGENT=) untuk mematikan.
    'ssh_agent' => env('PANEL_SSH_AGENT', PHP_OS_FAMILY === 'Windows' ? '\\\\.\\pipe\\openssh-ssh-agent' : (getenv('SSH_AUTH_SOCK') ?: null)) ?: null,

    // stack.sh yang di-upload ke server lewat tombol "Upload stack.sh": stack-kit/ ikut di project ini (edit di sini).
    'stack_sh' => env('PANEL_STACK_SH', base_path('stack-kit/stack.sh')),

    // Terminal interaktif (host root): scripts/terminal-server.mjs, WebSocket di 127.0.0.1:<port>, menjalankan ssh.exe asli.
    'terminal_port' => (int) env('PANEL_TERMINAL_PORT', 7681),
    'node_bin' => env('PANEL_NODE', 'node'),

    // Discord / Slack incoming-webhook URL: a message when a deploy, rollback or push-triggered deploy FAILS (kosong = mati).
    'notify_url' => env('PANEL_NOTIFY_URL'),

    // WhatsApp notifications (same failures), sent by scripts/wa-send.mjs with the panel's own linked device (link it once:
    // `npm run wa:login`, scan the QR). Number (08.../62...) or jid; empty = off.
    'wa_to' => env('PANEL_WA_TO'),

    // Email address for the same failures (uses the MAIL_* settings); empty = off.
    'notify_mail' => env('PANEL_NOTIFY_MAIL'),

    // rclone remote:path (mis. s3:bucket/backups): backup terjadwal juga disalin ke sana (rclone harus terpasang & dikonfigurasi di server).
    'backup_rclone' => env('PANEL_BACKUP_RCLONE'),

    // Folder stack per host alias; default /var/www/<user ssh>.
    'stack_dirs' => [
        // 'Root-Host' => '/var/www/deployer',
    ],
];
