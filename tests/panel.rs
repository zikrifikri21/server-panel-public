//! The panel's HTTP surface: who gets in, what is validated and confirmed before anything reaches ssh.

use app::models::User;
use laravel::http::client::Attachment;
use laravel::testing::prelude::*;
use serde_json::json;

async fn migrate(app: &Application) {
    app.command("migrate").await.assert_successful();
}

async fn user() -> User {
    User::factory().create().await.unwrap()
}

#[laravel::test]
async fn guests_are_sent_to_the_login_page(app: Application) {
    migrate(&app).await;
    for path in ["/dashboard", "/servers", "/transfers", "/settings/profile"] {
        app.get(path).await.assert_redirect_to("/login");
    }
    app.get("/login")
        .await
        .assert_ok()
        .assert_inertia()
        .component("auth/login");
}

#[laravel::test]
async fn register_then_see_the_pages(app: Application) {
    migrate(&app).await;
    app.post("/register")
        .form([
            ("name", "Panel"),
            ("email", "panel@example.com"),
            ("password", "correct horse battery"),
            ("password_confirmation", "correct horse battery"),
        ])
        .await
        .assert_redirect_to("/dashboard")
        .assert_authenticated();

    let user = user().await;
    for (path, page) in [
        ("/dashboard", "dashboard"),
        ("/servers", "servers/index"),
        ("/servers/demo", "servers/show"),
        ("/transfers", "transfers/index"),
        ("/docs", "docs"),
        ("/settings/profile", "settings/profile"),
        ("/settings/notifications", "settings/notifications"),
    ] {
        app.get(path)
            .acting_as(&user)
            .await
            .assert_ok()
            .assert_inertia()
            .component(page);
    }
    app.get("/servers/unknown").acting_as(&user).await.assert_status(404);
}

#[laravel::test]
async fn dangerous_commands_need_confirmation_and_are_logged(app: Application) {
    migrate(&app).await;
    let user = user().await;
    app.post("/servers/demo/exec")
        .acting_as(&user)
        .json(json!({ "command": "sudo rm -rf /" }))
        .await
        .assert_status(409)
        .assert_json_path("needs_confirm", true);
    app.assert_database_has("activities", json!({ "action": "servers.exec", "host": "demo" }))
        .await;
}

#[laravel::test]
async fn bad_input_never_reaches_ssh(app: Application) {
    migrate(&app).await;
    let user = user().await;
    for (path, body) in [
        ("/servers/demo/deploy", json!({ "app": "x; rm -rf /" })),
        ("/servers/demo/git/pull", json!({ "folder": "../etc" })),
        (
            "/servers/demo/files/op",
            json!({ "action": "chown", "paths": ["/var/www/deploy/a"], "name": "-R" }),
        ),
        ("/servers/demo/files/move", json!({ "from": "relative", "to": "/tmp" })),
    ] {
        app.post(path).acting_as(&user).json(body).await.assert_status(422);
    }
}

#[laravel::test]
async fn a_failed_ssh_login_answers_json(app: Application) {
    migrate(&app).await;
    // port 1 on this machine: refused (or no ssh client at all) — either way the JSON the frontend reads
    let user = user().await;
    app.get("/servers/demo/test")
        .header("accept", "application/json")
        .acting_as(&user)
        .await
        .assert_status(502)
        .assert_json_path("needs_secret", false);
}

#[laravel::test]
async fn webhooks_need_the_signature(app: Application) {
    migrate(&app).await;
    app.post("/hooks/demo/blog").json(json!({})).await.assert_status(403);

    let signature = |secret: &str, body: &str| {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body.as_bytes());
        format!("sha256={:x}", mac.finalize().into_bytes())
    };
    let user = user().await;
    let webhook = app.get("/servers/demo/webhook?app=blog").acting_as(&user).await.json();
    let secret = webhook["secret"].as_str().unwrap();
    assert!(webhook["url"].as_str().unwrap().ends_with("/hooks/demo/blog"));

    app.post("/hooks/demo/blog")
        .header("x-hub-signature-256", signature(secret, "{}"))
        .header("x-github-event", "ping")
        .header("content-type", "application/json")
        .body("{}")
        .await
        .assert_ok()
        .assert_json_path("pong", true);
}

#[laravel::test]
async fn an_uploaded_archive_is_seen(app: Application) {
    migrate(&app).await;
    // past validation it reaches ssh (502: nothing listens), instead of "the archive field is required"
    let user = user().await;
    app.post("/servers/demo/apps")
        .acting_as(&user)
        .header("accept", "application/json")
        .form([
            ("name", "blog"),
            ("type", "auto"),
            ("domain", "blog.test"),
            ("source", "upload"),
        ])
        .attach("archive", Attachment::from_data("x", "blog.tar.gz"))
        .await
        .assert_status(502);
}
