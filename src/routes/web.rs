use laravel::auth::{Authenticate, RedirectIfAuthenticated};
use laravel::http::Method;
use laravel::http::middleware::{LimitBody, LimitUploads, PreventRequestForgery, Throttle, Timeout};
use laravel::prelude::*;

use crate::http::handlers::{auth, files, hooks, pages, servers, settings, transfers, tty};
use crate::http::middleware::log_activity;

pub fn routes(route: &mut Router) {
    route.redirect("/", "/dashboard");

    // GitHub push webhook and the server's failure report: no login, authenticated by an HMAC signature
    route
        .without_middleware::<PreventRequestForgery>()
        .middleware((Throttle::per_minute(30), Timeout::none()))
        .group(|route| {
            route.post("/hooks/{host}/{app}/failed", hooks::failed);
            route.post("/hooks/{host}/{app}", hooks::push);
        });

    // SSH commands run for minutes (deploys, backups, uploads): their own timeouts apply, not the request's
    route.middleware((Authenticate, Timeout::none())).group(|route| {
        route.middleware(log_activity).group(panel);
    });

    route.middleware(Authenticate).group(account);

    route.middleware(RedirectIfAuthenticated).group(guest);

    route
        .fallback(async || laravel::abort(404))
        .without_middleware::<PreventRequestForgery>();
}

fn panel(route: &mut Router) {
    route.get("/dashboard", pages::dashboard);
    route.get("/servers", servers::index);
    route.get("/mcp", pages::mcp_page);
    route.get("/docs", pages::docs);
    route.post("/stack-sh/upload", servers::upload_stack_sh);

    route.prefix("/servers/{host}").group(|route| {
        route.get("/", servers::show);
        route.get("/overview", servers::overview);
        route.get("/test", servers::test);
        route.get("/logs", servers::logs);
        route.post("/deploy", servers::deploy);
        route.get("/history", servers::history);
        route.get("/webhook", servers::webhook);
        route.get("/deploy-log", servers::deploy_log);
        route.post("/unrelease", servers::unrelease);
        route.post("/rollback", servers::rollback);
        route.put("/apps-list", servers::update_apps_list);
        route
            .post("/secret", servers::store_secret)
            .middleware(Throttle::per_minute(10));
        route.delete("/secret", servers::forget_secret);
        route.post("/exec", servers::exec);
        route.get("/tty/token", tty::token);
        route.get("/health/token", tty::health_token);
        route.get("/health", servers::health);
        route.get("/fs/token", tty::fs_token);
        route
            .post("/apps", servers::store_app)
            .middleware(LimitUploads::megabytes(1024));
        route.get("/apps/candidates", servers::app_candidates);
        route.get("/files", transfers::browse);
        route.post("/files/move", files::move_item);
        route.post("/files/op", files::op);
        route
            .post("/files/upload", files::upload)
            .middleware(LimitUploads::megabytes(1024));
        route.get("/files/download", files::download);
        route.post("/backup", servers::backup);
        route.get("/backup-schedule", servers::backup_status);
        route.on(&[Method::POST], "/backup-schedule", servers::backup_schedule);
        route.post("/db-migrate", servers::db_migrate);
        route.post("/git/pull", servers::git_pull);
        route.get("/files/tree", files::tree);
        route.get("/files/read", files::read);
        // a 2 MB file is larger than that once JSON-escaped
        route
            .put("/files/write", files::write)
            .middleware(LimitBody::megabytes(14));
        route.get("/stack-sh", servers::stack_sh_status);
        route.post("/stack-sh/repair", servers::repair_stack_sh);
    });

    route.get("/transfers", transfers::index);
    route.post("/transfers", transfers::store);
    route.post("/transfers/poll", transfers::poll);
    route.delete("/transfers/{transfer}", transfers::destroy);
}

fn account(route: &mut Router) {
    route.redirect("/settings", "/settings/profile");
    route.get("/settings/profile", settings::profile);
    route.patch("/settings/profile", settings::update_profile);
    route.delete("/settings/profile", settings::delete_profile);
    route.get("/settings/password", settings::password);
    route.put("/settings/password", settings::update_password);
    route.get("/settings/notifications", settings::notifications);
    route.get("/settings/notifications/status", settings::notification_status);
    route.put("/settings/notifications", settings::update_notifications);
    route.post("/settings/notifications/wa/connect", settings::connect);
    route.post("/settings/notifications/wa/disconnect", settings::disconnect);
    route
        .post("/settings/notifications/test", settings::test_notification)
        .middleware((Throttle::per_minute(6), Timeout::none()));
    route.get("/settings/appearance", settings::appearance);

    route.get("/confirm-password", auth::confirm_page);
    route.post("/confirm-password", auth::confirm);
    route.post("/logout", auth::logout);
}

fn guest(route: &mut Router) {
    route.get("/register", auth::register_page);
    route.post("/register", auth::register);
    route.get("/login", auth::login_page);
    route.post("/login", auth::login);
    route.get("/forgot-password", auth::forgot_page);
    route.post("/forgot-password", auth::forgot);
    route.get("/reset-password/{token}", auth::reset_page);
    route.post("/reset-password", auth::reset);
}
