//! Tokens for scripts/terminal-server.mjs (WebSocket on 127.0.0.1, real `ssh` from this machine), started here when it
//! is not running. Neither keystrokes nor file contents then pass through the panel:
//!  - token:    interactive shell;
//!  - fs_token: one kept-open ssh connection for the code editor, confined like the file endpoints (the stack folder,
//!    the whole server for root), which stay as the fallback.

use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use laravel::auth::Authenticated;
use laravel::crypt;
use laravel::prelude::*;
use serde_json::{Value, json};

use crate::config::panel::{base_path, panel};
use crate::models::User;
use crate::services::ssh_config::Host;
use crate::services::{secrets, servers, spawn_detached, ssh_config};

type Me = Authenticated<User>;

pub async fn token(Authenticated(user): Me, Params(alias): Params<String>) -> laravel::Result<Json<Value>> {
    let host = ssh_config::host(&alias)?;
    let mut claims = json!({ "kind": "tty", "host": alias });
    if host.user != "root" {
        claims["dir"] = servers::stack_dir(&host).into();
    }
    url(user.id, &host, claims).await
}

pub async fn fs_token(Authenticated(user): Me, Params(alias): Params<String>) -> laravel::Result<Json<Value>> {
    let host = ssh_config::host(&alias)?;
    // same scope as services::files::scope(): '' = the whole server
    let scope = if host.user == "root" {
        String::new()
    } else {
        servers::stack_dir(&host)
    };
    url(user.id, &host, json!({ "kind": "fs", "host": alias, "scope": scope })).await
}

/// Dashboard: scripts/health.sh streaming a sample every 2 s over one ssh connection (key hosts; others poll HTTP).
pub async fn health_token(Authenticated(user): Me, Params(alias): Params<String>) -> laravel::Result<Json<Value>> {
    let host = ssh_config::host(&alias)?;
    url(user.id, &host, json!({ "kind": "health", "host": alias })).await
}

/// ws:// URL with a signed, 60 s, single-use token (the server remembers used signatures). A password / passphrase the
/// user entered rides along encrypted (APP_KEY): the browser carries it but cannot read it.
async fn url(user: i64, host: &Host, mut claims: Value) -> laravel::Result<Json<Value>> {
    let port = panel().terminal_port;
    ensure_server(port).await?;
    if let Some(secret) = secrets::get(Some(user), host).await? {
        claims["pw"] = crypt::encrypt_string(&secret)?.into();
    }
    claims["u"] = user.into();
    claims["config"] = panel().ssh_config().display().to_string().into();
    claims["exp"] = (laravel::now().timestamp().as_second() + 60).into();
    claims["n"] = laravel::str::random(16).into();

    let key = laravel::config().app.key.clone().unwrap_or_default();
    Ok(Json(
        json!({ "url": format!("ws://127.0.0.1:{port}/?t={}", sign(&claims, &key)) }),
    ))
}

/// base64url(claims).base64url(HMAC-SHA256), as terminal-server.mjs verifies it.
fn sign(claims: &Value, key: &str) -> String {
    let body = URL_SAFE_NO_PAD.encode(claims.to_string());
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts keys of any length");
    mac.update(body.as_bytes());
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

fn listening(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

async fn ensure_server(port: u16) -> laravel::Result<()> {
    if listening(port) {
        return Ok(());
    }
    let log = laravel::config().app.storage_path("logs/terminal-server.log");
    let log = std::path::absolute(&log)?.display().to_string();
    let script = base_path("scripts/terminal-server.mjs").display().to_string();
    // node writes its own log (second argument): no shell around it to redirect output
    spawn_detached(&panel().node_bin, &[&script, &port.to_string(), &log], &base_path(""))?;
    for _ in 0..30 {
        if listening(port) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(laravel::abort_with(
        503,
        format!("terminal-server tidak mau jalan — lihat {log}"),
    ))
}
