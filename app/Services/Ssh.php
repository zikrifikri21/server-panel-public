<?php

namespace App\Services;

use phpseclib3\Crypt\PublicKeyLoader;
use phpseclib3\Exception\NoKeyLoadedException;
use phpseclib3\Net\SFTP;
use phpseclib3\System\SSH\Agent;

/**
 * SSH/SFTP to hosts from ~/.ssh/config (phpseclib). Auth order: ssh-agent, IdentityFile (passphrase from
 * SshSecrets if the key is encrypted), server password from SshSecrets. Host keys are pinned on first use.
 */
class Ssh
{
    /** @var array<string, SFTP> */
    private array $connections = [];

    public function __construct(
        private SshConfig $config,
        private SshSecrets $secrets,
        private string $knownHostsPath,
        private ?string $agentAddress = null,
    ) {}

    /**
     * Run a bash script (login shell) and return its combined stdout+stderr.
     *
     * @param  (callable(string): void)|null  $output  receives output chunks as they arrive
     */
    public function run(string $alias, string $script, int $timeout = 30, ?callable $output = null): SshResult
    {
        $ssh = $this->connect($alias);
        $ssh->setTimeout($timeout);
        $buffer = '';
        $ssh->exec('bash -lc '.self::quote($script), function (string $chunk) use (&$buffer, $output) {
            $buffer .= $chunk;
            if ($output) {
                $output($chunk);
            }
        });

        $exit = $ssh->isTimeout() ? 124 : (int) $ssh->getExitStatus();

        return new SshResult($exit, $buffer.($exit === 124 ? "\n[timeout setelah {$timeout} detik]" : ''));
    }

    /** Upload a local file (or a string with $isData) to an absolute remote path. */
    public function put(string $alias, string $remotePath, string $source, bool $isData = false): void
    {
        $sftp = $this->connect($alias);
        if (! $sftp->put($remotePath, $source, $isData ? SFTP::SOURCE_STRING : SFTP::SOURCE_LOCAL_FILE)) {
            throw new SshException("Upload ke {$remotePath} gagal: ".($sftp->getLastSFTPError() ?: 'tidak diketahui'));
        }
    }

    public function connect(string $alias): SFTP
    {
        if (isset($this->connections[$alias])) {
            return $this->connections[$alias];
        }

        $host = $this->config->find($alias) ?? throw new SshException("Host '{$alias}' tidak ada di ssh config");
        if ($host['user'] === '') {
            throw new SshException("Host '{$alias}' belum punya User di ssh config");
        }

        $sftp = new SFTP($host['hostname'], $host['port'], 10);
        try {
            $this->verifyHostKey($sftp, "{$host['hostname']}:{$host['port']}");
        } catch (SshException $e) {
            throw $e;   // ours, e.g. "host key BERUBAH": must reach the user as is
        } catch (\RuntimeException $e) {
            // phpseclib's "Cannot connect to ...: Error 10060/110" = no answer at all (timeout), 10061/111 = refused
            $refused = preg_match('/Error (10061|111)\b/', $e->getMessage()) === 1;
            throw new SshException($refused
                ? "{$host['hostname']}:{$host['port']} menolak koneksi — sshd mati atau port SSH-nya lain."
                : "{$host['hostname']}:{$host['port']} tidak menjawab (timeout). Cek internet laptop; bila host lain lancar, kemungkinan firewall server / penyedia VPS sedang memblokir IP ini (mis. ufw limit 22 karena terlalu banyak koneksi). Coba lagi sebentar.");
        }

        // Keys already unlocked in ssh-agent (`ssh-add`) need no passphrase here.
        $agent = $this->agent();
        if ($agent !== null && $sftp->login($host['user'], $agent)) {
            return $this->connections[$alias] = $sftp;
        }

        $secret = $this->secrets->get($host);
        $loggedIn = false;
        if ($host['identity'] !== null) {
            if (! is_file($host['identity'])) {
                throw new SshException("IdentityFile tidak ditemukan: {$host['identity']}");
            }
            $unlocked = $this->secrets->unlockedKey($host);
            // ask at once: phpseclib finds out only by running the key's bcrypt KDF in PHP (~15 s per request)
            if ($unlocked === null && $secret === null && self::encrypted(file_get_contents($host['identity']))) {
                throw new SshException('Key ini memakai passphrase. Masukkan passphrase-nya.', needsSecret: true);
            }
            try {
                $key = $unlocked !== null
                    ? PublicKeyLoader::load($unlocked)
                    : PublicKeyLoader::load(file_get_contents($host['identity']), $secret ?? false);
                if ($unlocked === null && $secret !== null) {
                    $this->secrets->storeUnlockedKey($host, $key->withPassword(false)->toString('OpenSSH'));
                }
                $loggedIn = $sftp->login($host['user'], $key);
            } catch (NoKeyLoadedException) {
                throw new SshException($secret === null
                    ? 'Key ini memakai passphrase. Masukkan passphrase-nya.'
                    : 'Passphrase salah.', needsSecret: true);
            }
        } elseif ($secret !== null) {
            $loggedIn = $sftp->login($host['user'], $secret);
        }

        if (! $loggedIn) {
            if ($secret !== null) {
                $this->secrets->forget($host);
            }
            throw new SshException(match (true) {
                $host['identity'] !== null => 'Key ditolak server ('.basename($host['identity']).').',
                $secret === null => 'Server ini login dengan password. Masukkan password.',
                default => 'Password salah.',
            }, needsSecret: $host['identity'] === null);
        }

        return $this->connections[$alias] = $sftp;
    }

    /** A private key with a passphrase, read from its header (OpenSSH: ciphername not "none"; PEM: "ENCRYPTED"). */
    public static function encrypted(string $key): bool
    {
        if (! preg_match('/-----BEGIN OPENSSH PRIVATE KEY-----(.+?)-----END/s', $key, $m)) {
            return str_contains($key, 'ENCRYPTED');
        }
        $bin = (string) base64_decode(preg_replace('/\s+/', '', $m[1]), true);
        // "openssh-key-v1\0", then the cipher name as uint32 length + bytes
        $len = strlen($bin) >= 19 ? unpack('N', substr($bin, 15, 4))[1] : 0;

        return str_starts_with($bin, "openssh-key-v1\0") && substr($bin, 19, $len) !== 'none';
    }

    /** ssh-agent (Windows OpenSSH named pipe or SSH_AUTH_SOCK), or null when none runs / it holds no keys. */
    private function agent(): ?Agent
    {
        if ($this->agentAddress === null) {
            return null;
        }
        try {
            $agent = new Agent($this->agentAddress);

            return $agent->requestIdentities() === [] ? null : $agent;
        } catch (\Throwable) {
            return null;
        }
    }

    /** POSIX single-quote for the remote bash (PHP's escapeshellarg follows the local OS). */
    public static function quote(string $value): string
    {
        return "'".str_replace("'", "'\\''", $value)."'";
    }

    /** Trust on first use: remember the server key, refuse to log in if it ever changes. */
    private function verifyHostKey(SFTP $sftp, string $server): void
    {
        $key = $sftp->getServerPublicHostKey();
        if ($key === false) {
            throw new SshException("Server {$server} tidak bisa dihubungi.");
        }

        $known = is_file($this->knownHostsPath) ? json_decode(file_get_contents($this->knownHostsPath), true) : [];
        if (! isset($known[$server])) {
            $known[$server] = $key;
            @mkdir(dirname($this->knownHostsPath), 0700, true);
            file_put_contents($this->knownHostsPath, json_encode($known, JSON_PRETTY_PRINT));
        } elseif ($known[$server] !== $key) {
            throw new SshException("Host key {$server} BERUBAH sejak koneksi pertama — kemungkinan server diganti atau ada penyadapan. Koneksi dibatalkan. Hapus entri di {$this->knownHostsPath} bila perubahan ini memang sah.");
        }
    }
}
