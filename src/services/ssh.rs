//! SSH to hosts of ~/.ssh/config with the system's OpenSSH client, the same one the interactive terminal uses: it reads
//! the config, talks to ssh-agent and pins host keys on first use (accept-new). A stored password / passphrase is handed
//! over through SSH_ASKPASS (this binary, see main.rs).
//!
//! ponytail: one login per command. OpenSSH on Windows has no ControlMaster; if logins get slow or a firewall limits
//! them, batch the commands of one request or keep a connection open.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

use crate::config::panel::panel;
use crate::services::secrets;
use crate::services::ssh_config::{self, Host};

pub const ASKPASS_ENV: &str = "PANEL_ASKPASS_SECRET";

/// Connection / login failure. needs_secret = the UI should ask for a password or key passphrase.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct SshError {
    pub message: String,
    pub needs_secret: bool,
}

impl SshError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            needs_secret: false,
        }
    }

    pub fn status(&self) -> u16 {
        if self.needs_secret { 401 } else { 502 }
    }
}

pub struct SshResult {
    pub code: i32,
    pub output: String,
}

impl SshResult {
    pub fn successful(&self) -> bool {
        self.code == 0
    }
}

/// POSIX single-quote for the remote bash.
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

pub enum Source<'a> {
    Bytes(&'a [u8]),
    /// Local files, their bytes one after another.
    Files(Vec<PathBuf>),
}

/// SSH as one panel user (whose saved secrets are used); None for the webhook, where nobody is logged in.
#[derive(Clone, Copy)]
pub struct Ssh {
    pub user: Option<i64>,
}

impl Ssh {
    async fn command(&self, alias: &str) -> laravel::Result<(Command, Host)> {
        let host = ssh_config::host(alias)?;
        if host.user.is_empty() {
            return Err(SshError::new(format!("Host '{alias}' belum punya User di ssh config")).into());
        }
        if let Some(identity) = &host.identity
            && !std::path::Path::new(identity).is_file()
        {
            return Err(SshError::new(format!("IdentityFile tidak ditemukan: {identity}")).into());
        }
        let config = panel();
        let mut command = Command::new(config.ssh_bin());
        command
            .arg("-F")
            .arg(config.ssh_config())
            .args([
                "-T",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                "LogLevel=ERROR",
            ])
            .kill_on_drop(true);
        match secrets::get(self.user, &host).await? {
            Some(secret) => {
                command
                    .args(["-o", "NumberOfPasswordPrompts=1"])
                    .env(ASKPASS_ENV, secret)
                    .env("SSH_ASKPASS", std::env::current_exe()?)
                    .env("SSH_ASKPASS_REQUIRE", "force");
                if std::env::var_os("DISPLAY").is_none() {
                    command.env("DISPLAY", ":0");
                }
            }
            None => {
                command.args(["-o", "BatchMode=yes"]);
            }
        }
        command.arg("--").arg(&host.alias);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        Ok((command, host))
    }

    /// What ssh itself said when it could not run the command (exit 255).
    async fn failure(&self, host: &Host, stderr: &str) -> laravel::Error {
        let server = format!("{}:{}", host.hostname, host.port);
        let had_secret = secrets::has(self.user, host).await.unwrap_or(false);
        let error = if stderr.contains("HOST IDENTIFICATION HAS CHANGED")
            || stderr.contains("Host key verification failed")
        {
            SshError::new(format!(
                "Host key {server} BERUBAH sejak koneksi pertama — kemungkinan server diganti atau ada penyadapan. Koneksi dibatalkan. Hapus entrinya di ~/.ssh/known_hosts bila perubahan ini memang sah."
            ))
        } else if stderr.contains("Permission denied") {
            if had_secret {
                let _ = secrets::forget(self.user, host).await;
            }
            let locked = host
                .identity
                .as_ref()
                .and_then(|path| std::fs::read_to_string(path).ok())
                .is_some_and(|key| ssh_config::encrypted(&key));
            let (message, needs_secret) = match (&host.identity, had_secret) {
                (Some(_), false) if locked => ("Key ini memakai passphrase. Masukkan passphrase-nya.".to_owned(), true),
                (Some(_), true) if locked => ("Passphrase salah.".to_owned(), true),
                (Some(path), _) => {
                    let name = std::path::Path::new(path)
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy();
                    (format!("Key ditolak server ({name})."), false)
                }
                (None, false) => ("Server ini login dengan password. Masukkan password.".to_owned(), true),
                (None, true) => ("Password salah.".to_owned(), true),
            };
            SshError { message, needs_secret }
        } else if stderr.contains("refused") {
            SshError::new(format!("{server} menolak koneksi — sshd mati atau port SSH-nya lain."))
        } else if stderr.contains("timed out") {
            SshError::new(format!(
                "{server} tidak menjawab (timeout). Cek internet laptop; bila host lain lancar, kemungkinan firewall server / penyedia VPS sedang memblokir IP ini (mis. ufw limit 22 karena terlalu banyak koneksi). Coba lagi sebentar."
            ))
        } else {
            SshError::new(format!("ssh ke {server} gagal: {}", stderr.trim()))
        };
        error.into()
    }

    /// Run a bash script (login shell), handing combined stdout+stderr to `output` as it arrives; the exit code.
    pub async fn exec(
        &self,
        alias: &str,
        script: &str,
        timeout: u64,
        output: &mpsc::Sender<Vec<u8>>,
    ) -> laravel::Result<i32> {
        let (mut command, host) = self.command(alias).await?;
        // the script goes over stdin: no command-line length limit, no quoting
        command.arg(r#"bash -c 'exec 2>&1; exec bash -lc "$(cat)"'"#);
        let mut child = spawn(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped()),
        )?;

        let mut stdin = child.stdin.take().expect("piped");
        let script = script.replace("\r\n", "\n");
        tokio::spawn(async move {
            let _ = stdin.write_all(script.as_bytes()).await;
        });
        let mut stderr = child.stderr.take().expect("piped");
        let errors = tokio::spawn(async move {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text).await;
            text
        });

        let mut stdout = child.stdout.take().expect("piped");
        let mut received = false;
        let run = async {
            let mut buffer = vec![0; 8192];
            loop {
                let n = stdout.read(&mut buffer).await?;
                if n == 0 {
                    break;
                }
                received = true;
                // a closed page stops listening; the command still runs to its end
                let _ = output.send(buffer[..n].to_vec()).await;
            }
            child.wait().await
        };
        let status = match tokio::time::timeout(Duration::from_secs(timeout), run).await {
            Ok(status) => status?,
            Err(_) => {
                let _ = output
                    .send(format!("\n[timeout setelah {timeout} detik]").into_bytes())
                    .await;
                return Ok(124);
            }
        };
        let code = status.code().unwrap_or(-1);
        if code == 255 && !received {
            let stderr = errors.await.unwrap_or_default();
            return Err(self.failure(&host, &stderr).await);
        }
        Ok(code)
    }

    pub async fn run(&self, alias: &str, script: &str, timeout: u64) -> laravel::Result<SshResult> {
        let (sender, mut receiver) = mpsc::channel(16);
        let collect = async {
            let mut all = Vec::new();
            while let Some(chunk) = receiver.recv().await {
                all.extend(chunk);
            }
            all
        };
        let run = async {
            let code = self.exec(alias, script, timeout, &sender).await;
            drop(sender);
            code
        };
        let (code, output) = tokio::join!(run, collect);
        Ok(SshResult {
            code: code?,
            output: String::from_utf8_lossy(&output).into_owned(),
        })
    }

    /// Log in without doing anything, so a missing password answers 401 JSON before a response starts streaming.
    pub async fn connect(&self, alias: &str) -> laravel::Result<()> {
        self.run(alias, "true", 30).await.map(drop)
    }

    /// A running remote command whose raw stdout the caller reads (downloads: stderr stays out of the bytes).
    pub async fn pipe(&self, alias: &str, remote_command: &str) -> laravel::Result<Child> {
        let (mut command, _) = self.command(alias).await?;
        command.arg(remote_command);
        spawn(
            command
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null()),
        )
    }

    /// The whole of a remote file, byte for byte.
    pub async fn get(&self, alias: &str, path: &str) -> laravel::Result<Vec<u8>> {
        let (mut command, host) = self.command(alias).await?;
        command.arg(format!("cat -- {}", quote(path))).stdin(Stdio::null());
        let output = tokio::time::timeout(Duration::from_secs(60), command.output())
            .await
            .map_err(|_| SshError::new(format!("Membaca {path} terlalu lama")))??;
        match output.status.code() {
            Some(0) => Ok(output.stdout),
            Some(255) => Err(self.failure(&host, &String::from_utf8_lossy(&output.stderr)).await),
            _ => Err(laravel::abort_with(422, format!("Tidak bisa membaca {path}"))),
        }
    }

    /// Upload bytes or a local file to a remote path.
    pub async fn put(&self, alias: &str, remote: &str, source: Source<'_>) -> laravel::Result<()> {
        self.feed(alias, &format!("cat > {}", quote(remote)), source)
            .await
            .map_err(|error| match error.downcast_ref::<SshError>() {
                Some(_) => error,
                None => SshError::new(format!("Upload ke {remote} gagal: {error}")).into(),
            })
    }

    /// Run a remote command with the given bytes / file on its stdin.
    pub async fn feed(&self, alias: &str, remote_command: &str, source: Source<'_>) -> laravel::Result<()> {
        let (mut command, host) = self.command(alias).await?;
        command.arg(remote_command);
        let mut child = spawn(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped()),
        )?;
        let mut stdin = child.stdin.take().expect("piped");
        let sent = match source {
            Source::Bytes(bytes) => stdin.write_all(bytes).await,
            Source::Files(paths) => {
                let mut sent = Ok(());
                for path in paths {
                    let mut file = tokio::fs::File::open(path).await?;
                    sent = tokio::io::copy(&mut file, &mut stdin).await.map(drop);
                    if sent.is_err() {
                        break;
                    }
                }
                sent
            }
        };
        drop(stdin);
        let output = child.wait_with_output().await?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        match output.status.code() {
            Some(0) => Ok(sent?),
            Some(255) => Err(self.failure(&host, &stderr).await),
            _ => Err(laravel::Error::msg(stderr.trim().to_owned())),
        }
    }
}

fn spawn(command: &mut Command) -> laravel::Result<Child> {
    command
        .spawn()
        .map_err(|e| SshError::new(format!("ssh tidak bisa dijalankan: {e}")).into())
}
