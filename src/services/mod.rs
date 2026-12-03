pub mod files;
pub mod mcp;
pub mod notifier;
pub mod secrets;
pub mod servers;
pub mod settings;
pub mod ssh;
pub mod ssh_config;

use std::process::Stdio;

/// Starts a program that must outlive the request: no inherited streams, no console window, its own process group.
pub fn spawn_detached(program: &str, args: &[&str], dir: &std::path::Path) -> std::io::Result<()> {
    let mut command = std::process::Command::new(program);
    command
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000 | 0x0000_0200);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command.spawn().map(drop)
}
