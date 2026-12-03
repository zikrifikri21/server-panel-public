//! "Something failed" messages: WhatsApp (scripts/wa-send.mjs) and email, each only when configured. Never fails.

use std::fs::File;
use std::time::Duration;

use laravel::mail::{self, Message};
use serde_json::{Value, json};
use tokio::process::Command;

use crate::config::panel::{base_path, panel};
use crate::services::settings;

pub async fn send(text: &str) {
    check(text).await;
}

/// Send and say how each channel went: "ok", "off" (not configured) or the error.
pub async fn check(text: &str) -> Value {
    let wa = report(whatsapp(text).await);
    let email = report(mail(text).await);
    json!({ "wa": wa, "mail": email })
}

fn report(result: laravel::Result<&'static str>) -> String {
    match result {
        Ok(state) => state.to_owned(),
        Err(error) => {
            tracing::error!(error = %error, "notification failed");
            error.to_string()
        }
    }
}

/// The panel's own WhatsApp session (storage/app/wa-auth). One sender at a time: two processes on one session kick
/// each other, so concurrent notifications queue on a file lock.
async fn whatsapp(text: &str) -> laravel::Result<&'static str> {
    let to = settings::value("wa_to");
    if to.is_empty() {
        return Ok("off");
    }
    let path = panel().state_path("wa-send.lock");
    let _lock = tokio::task::spawn_blocking(move || -> std::io::Result<File> {
        let file = File::create(path)?;
        file.lock()?;
        Ok(file)
    })
    .await??;
    let mut command = Command::new(panel().node_bin);
    command
        .args(["scripts/wa-send.mjs", &to, text])
        .current_dir(base_path(""))
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::time::timeout(Duration::from_secs(120), command.output()).await??;
    if !output.status.success() {
        let said = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stderr),
            String::from_utf8_lossy(&output.stdout)
        );
        return Err(laravel::Error::msg(format!("WhatsApp: {}", said.trim())));
    }
    Ok("ok")
}

async fn mail(text: &str) -> laravel::Result<&'static str> {
    let to = settings::value("notify_mail");
    if to.is_empty() {
        return Ok("off");
    }
    let mut subject: String = text.chars().take(70).collect();
    if subject.len() < text.len() {
        subject.push('…');
    }
    mail::to(to.as_str())
        .send(
            Message::new()
                .subject(format!("Server panel: {subject}"))
                .text(text.to_owned()),
        )
        .await?;
    Ok("ok")
}
