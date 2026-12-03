//! Profile, password, appearance and "Notifikasi" (where failures are reported: WhatsApp, email, Discord/Slack, and
//! where scheduled backups are copied).

use laravel::auth::{Auth, Authenticated};
use laravel::hash::Password;
use laravel::http::StatusCode;
use laravel::inertia::{self, Page, props};
use laravel::model::update;
use laravel::prelude::*;
use laravel::session::Session;
use laravel::validation::invalid;
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::config::panel::{base_path, panel};
use crate::models::User;
use crate::services::{notifier, settings, spawn_detached};

pub async fn profile(session: Session) -> Page {
    let status: Option<String> = session.get("status");

    inertia::render("settings/profile", props! { mustVerifyEmail => false, status })
}

#[laravel::input]
#[validate(authenticated)]
pub struct Profile {
    #[validate(required, max_length(255))]
    name: String,
    #[validate(required, email, lowercase, max_length(255), unique(User::email, ignore = user))]
    email: String,
}

pub async fn update_profile(
    Authenticated(mut user): Authenticated<User>,
    Valid(form): Valid<Profile>,
) -> laravel::Result<Redirect> {
    let verified = user.email_verified_at.filter(|_| user.email == form.email);
    update!(user {
        name: &form.name,
        email: &form.email,
        email_verified_at: verified
    })
    .await?;

    Ok(redirect!(profile))
}

#[laravel::input]
#[validate(authenticated)]
pub struct DeleteAccount {
    #[validate(required, current_password)]
    password: Password,
}

pub async fn delete_profile(
    auth: Auth<User>,
    Authenticated(user): Authenticated<User>,
    Valid(_form): Valid<DeleteAccount>,
) -> laravel::Result<Redirect> {
    auth.logout().await?;
    user.delete().await?;

    Ok(Redirect::to("/"))
}

pub async fn password() -> Page {
    inertia::render("settings/password", props! { mustVerifyEmail => false })
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdatePassword {
    #[validate(required, current_password)]
    current_password: Password,
    #[validate(required, password, confirmed)]
    password: Password,
}

pub async fn update_password(auth: Auth<User>, Valid(form): Valid<UpdatePassword>) -> laravel::Result<Redirect> {
    auth.update_password(&form.password).await?;

    Ok(Redirect::back())
}

pub async fn appearance() -> Page {
    inertia::render("settings/appearance", ())
}

pub async fn notifications() -> Page {
    let values: Map<String, Value> = settings::KEYS
        .iter()
        .map(|key| ((*key).to_owned(), settings::value(key).into()))
        .collect();

    inertia::render("settings/notifications", props! { settings => values })
}

/// The QR is valid about a minute; the login script gives up after 3.
const LOGIN_FRESH: i64 = 200;

fn read_json(name: &str) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(panel().state_path(name)).ok()?).ok()
}

/// wa-login.json while a QR login is recent.
fn login_state() -> Option<Value> {
    read_json("wa-login.json")
        .filter(|login| laravel::now().timestamp().as_second() - login["at"].as_i64().unwrap_or(0) < LOGIN_FRESH)
}

/// WhatsApp link state, and the QR while a login is running.
pub async fn notification_status() -> Json<Value> {
    let me = read_json("wa-auth/creds.json").and_then(|creds| creds["me"]["id"].as_str().map(str::to_owned));

    Json(json!({ "linked": me.is_some(), "me": me, "login": login_state() }))
}

#[laravel::input]
#[validate(authenticated)]
pub struct Targets {
    #[validate(
        max_length(60),
        regex(r"\A(\+?[0-9][0-9\s\-()]{6,}|[\w.:-]+@(s\.whatsapp\.net|g\.us))\z")
    )]
    wa_to: Option<String>,
    #[validate(email, max_length(200))]
    notify_mail: Option<String>,
    #[validate(url("https"), max_length(500))]
    notify_url: Option<String>,
    #[validate(max_length(200))]
    backup_rclone: Option<String>,
}

pub async fn update_notifications(Valid(form): Valid<Targets>) -> laravel::Result<Json<Value>> {
    // "remote:path" for rclone; it ends up on a shell command line on the server
    let rclone = Regex::new(r#"^[A-Za-z0-9_.-]+:[^\s'"`$;&|<>\\]*$"#).expect("valid regex");
    if form
        .backup_rclone
        .as_deref()
        .is_some_and(|value| !rclone.is_match(value))
    {
        invalid!(backup_rclone => "The backup rclone field format is invalid.");
    }
    settings::save(&[
        ("wa_to", form.wa_to.as_deref()),
        ("notify_mail", form.notify_mail.as_deref()),
        ("notify_url", form.notify_url.as_deref()),
        ("backup_rclone", form.backup_rclone.as_deref()),
    ])?;

    Ok(Json(json!({ "ok": true })))
}

/// Starts the QR login in the background; the page polls notification_status().
pub async fn connect() -> laravel::Result<Response> {
    let running = login_state().is_some_and(|login| matches!(login["state"].as_str(), Some("starting" | "qr")));
    if !running {
        let _ = std::fs::remove_file(panel().state_path("wa-login.json"));
        let script = base_path("scripts/wa-send.mjs").display().to_string();
        spawn_detached(&panel().node_bin, &[&script, "login", "--web"], &base_path(""))?;
    }

    Ok((StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response())
}

/// Forgets this panel's WhatsApp session (the linked device on the phone is removed from the phone's own list).
pub async fn disconnect() -> Json<Value> {
    let _ = std::fs::remove_dir_all(panel().state_path("wa-auth"));
    let _ = std::fs::remove_file(panel().state_path("wa-login.json"));

    Json(json!({ "ok": true }))
}

pub async fn test_notification() -> Json<Value> {
    Json(notifier::check("Tes notifikasi dari Server Panel: kalau pesan ini sampai, pengaturannya sudah benar.").await)
}
