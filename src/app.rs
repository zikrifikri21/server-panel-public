use laravel::foundation::ApplicationBuilder;
use laravel::http::StatusCode;
use laravel::http::middleware::TrimStrings;
use laravel::prelude::*;
use laravel::{Application, inertia, model};
use serde_json::json;

use crate::http::middleware::HandleInertiaRequests;
use crate::models::User;
use crate::routes;
use crate::services::ssh::SshError;

pub fn configure() -> ApplicationBuilder {
    Application::configure()
        .with_migrations(laravel::db::migrations!("database/migrations"))
        .with_auth(|auth, _| {
            auth.session::<model::Users<User>>();
        })
        .with_routing(|routing, _| {
            routing.web(routes::web::routes).health("/up");
        })
        .with_middleware(|middleware, _| {
            // a file saved from the editor must arrive byte for byte
            middleware.replace(TrimStrings::except([
                "content",
                "password",
                "password_confirmation",
                "current_password",
            ]));
            middleware.web(|web| {
                web.append(inertia::middleware(HandleInertiaRequests));
            });
        })
        .with_errors(|errors, _| {
            errors.render(|error: &SshError, _request, _status| {
                let status = StatusCode::from_u16(error.status()).unwrap_or(StatusCode::BAD_GATEWAY);
                let body = json!({ "message": error.message, "needs_secret": error.needs_secret });
                Some((status, Json(body)).into_response())
            });
        })
}

pub fn create() -> Application {
    configure().create()
}
