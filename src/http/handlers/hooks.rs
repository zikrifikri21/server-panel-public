//! Public endpoints (no login, no CSRF): every request must carry an HMAC of its raw body.

use laravel::http::StatusCode;
use laravel::prelude::*;
use regex::Regex;
use serde_json::{Value, json};

use crate::services::{notifier, servers, ssh_config};

async fn verify(host: &str, app: &str, request: &mut Request, header: &str) -> laravel::Result<Value> {
    request.load_input().await?;
    // the signature covers the raw body (not the parsed input)
    let body: &[u8] = request.content().map_or(&[], |bytes| bytes);
    if !servers::signed(host, app, body, request.header(header)) {
        return Err(laravel::abort_with(403, "signature salah"));
    }
    Ok(serde_json::from_slice(body).unwrap_or_default())
}

/// GitHub push -> pull + deploy that app. Needs a login the panel has without asking (ssh-agent / key without
/// passphrase): nobody is here to type it.
pub async fn push(Params((host, app)): Params<(String, String)>, mut request: Request) -> laravel::Result<Response> {
    let payload = verify(&host, &app, &mut request, "x-hub-signature-256").await?;
    let valid_app = Regex::new(r"^[a-z0-9][a-z0-9_-]*$")
        .expect("valid regex")
        .is_match(&app);
    if !valid_app || ssh_config::find(&host).is_none() {
        return Err(laravel::abort_with(404, "Not Found"));
    }

    let event = request.header("x-github-event").unwrap_or("");
    if event == "ping" {
        return Ok(Json(json!({ "ok": true, "pong": true })).into_response());
    }
    let branch = Regex::new(r"^refs/heads/([A-Za-z0-9._/-]+)$")
        .expect("valid regex")
        .captures(payload["ref"].as_str().unwrap_or(""))
        .filter(|_| event == "push")
        .map(|m| m[1].to_owned());
    let Some(branch) = branch else {
        return Ok(Json(json!({ "ok": true, "skipped": "bukan push ke branch" })).into_response());
    };

    let failed_url = route!(failed, (&host, &app))?;
    let result = match servers::start_hook(&host, &app, &branch, &failed_url).await {
        Ok(result) => result,
        // password host: nobody here to type it
        Err(error) => {
            let body = Json(json!({ "ok": false, "error": error.to_string() }));
            return Ok((StatusCode::SERVICE_UNAVAILABLE, body).into_response());
        }
    };
    if !result.successful() {
        let status = if result.code == 3 { 404 } else { 502 };
        return Err(laravel::abort_with(status, result.output.trim().to_owned()));
    }

    Ok((StatusCode::ACCEPTED, Json(json!({ "ok": true, "branch": branch }))).into_response())
}

/// The server's hook script reports a failed auto-deploy -> WhatsApp / email.
pub async fn failed(
    Params((host, app)): Params<(String, String)>,
    mut request: Request,
) -> laravel::Result<Json<Value>> {
    let payload = verify(&host, &app, &mut request, "x-panel-signature").await?;
    let message: String = payload["message"].as_str().unwrap_or("").chars().take(300).collect();
    if message.is_empty() {
        return Err(laravel::abort_with(422, "message kosong"));
    }

    notifier::send(&format!("[{host}/{app}] {message}")).await;

    Ok(Json(json!({ "ok": true })))
}
