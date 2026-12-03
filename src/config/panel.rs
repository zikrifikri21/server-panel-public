use std::path::PathBuf;

use laravel::config::Section;

/// `PANEL_*` settings. The notification targets are the defaults: the Notifikasi page overrides them (services::settings).
#[derive(Debug, Clone, Section)]
pub struct Panel {
    #[env("PANEL_HOME")]
    pub home: Option<String>,
    #[env("PANEL_SSH_CONFIG")]
    pub ssh_config: Option<String>,
    #[env("PANEL_SSH_BIN")]
    pub ssh_bin: Option<String>,
    #[env("PANEL_STACK_SH")]
    pub stack_sh: Option<String>,
    #[env("PANEL_TERMINAL_PORT", default = 7682)] // 7681 is the PHP panel's: both can run side by side
    pub terminal_port: u16,
    #[env("PANEL_NODE", default = "node")]
    pub node_bin: String,
    /// Stack folder per host alias, `Alias=/path,Other=/path`; default /var/www/<ssh user>.
    #[env("PANEL_STACK_DIRS", separator = ",")]
    pub stack_dirs: Vec<String>,
    #[env("PANEL_WA_TO")]
    pub wa_to: Option<String>,
    #[env("PANEL_NOTIFY_MAIL")]
    pub notify_mail: Option<String>,
    #[env("PANEL_NOTIFY_URL")]
    pub notify_url: Option<String>,
    #[env("PANEL_BACKUP_RCLONE")]
    pub backup_rclone: Option<String>,
    /// Where notify.json and the WhatsApp state live (tests move it); default storage/app.
    #[env("PANEL_STATE_DIR")]
    pub state_dir: Option<String>,
}

pub fn panel() -> Panel {
    laravel::config().section::<Panel>().clone()
}

impl Panel {
    pub fn home(&self) -> String {
        self.home
            .clone()
            .or_else(|| std::env::var("USERPROFILE").ok())
            .or_else(|| std::env::var("HOME").ok())
            .unwrap_or_default()
    }

    pub fn ssh_config(&self) -> PathBuf {
        match &self.ssh_config {
            Some(path) => path.into(),
            None => PathBuf::from(self.home()).join(".ssh").join("config"),
        }
    }

    /// The same ssh as scripts/terminal-server.mjs: on Windows the OpenSSH client that talks to the system's ssh-agent.
    pub fn ssh_bin(&self) -> String {
        let windows = "C:/Windows/System32/OpenSSH/ssh.exe";
        self.ssh_bin.clone().unwrap_or_else(|| {
            if cfg!(windows) && std::path::Path::new(windows).exists() {
                windows.into()
            } else {
                "ssh".into()
            }
        })
    }

    pub fn stack_sh(&self) -> PathBuf {
        match &self.stack_sh {
            Some(path) => path.into(),
            None => base_path("stack-kit/stack.sh"),
        }
    }

    pub fn stack_dir(&self, alias: &str, user: &str) -> String {
        self.stack_dirs
            .iter()
            .filter_map(|pair| pair.split_once('='))
            .find(|(host, _)| host.trim() == alias)
            .map(|(_, dir)| dir.trim().to_owned())
            .unwrap_or_else(|| format!("/var/www/{user}"))
    }

    pub fn state_path(&self, name: &str) -> PathBuf {
        match &self.state_dir {
            Some(dir) => PathBuf::from(dir).join(name),
            None => laravel::config().app.storage_path("app").join(name),
        }
    }
}

/// Absolute path inside the project (its root is APP_BASE_PATH, default the working directory).
pub fn base_path(path: &str) -> PathBuf {
    let base = laravel::config().app.base_path.join(path);
    std::path::absolute(&base).unwrap_or(base)
}
