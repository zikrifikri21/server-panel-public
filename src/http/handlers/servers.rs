//! The server pages and the actions on one server (services::servers).

use laravel::auth::Authenticated;
use laravel::http::{StatusCode, Streamed, UploadedFile};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::{Value, json};

use crate::http::handlers::ssh;
use crate::models::User;
use crate::services::servers::{self, Job};
use crate::services::{secrets, ssh_config};

type Me = Authenticated<User>;

pub async fn index(Authenticated(user): Me) -> laravel::Result<Page> {
    let hosts = servers::all_host_props(Some(user.id)).await?;
    let local = servers::local_stack_sha();

    Ok(inertia::render(
        "servers/index",
        props! { hosts, localStackSha => local },
    ))
}

pub async fn show(Authenticated(user): Me, Params(alias): Params<String>) -> laravel::Result<Page> {
    let info = ssh_config::host(&alias)?;
    let host = servers::host_props(&info, secrets::has(Some(user.id), &info).await?);
    let local = servers::local_stack_sha();
    let dir = servers::stack_dir(&info);
    // the same README.md that "Perbarui" uploads next to stack.sh
    let readme = servers::stack_readme();
    let dangerous = servers::dangerous_reasons();

    Ok(inertia::render(
        "servers/show",
        props! { host, localStackSha => local, stackDir => dir, stackReadme => readme, dangerous },
    ))
}

/// Store a password / key passphrase (until forgotten) after checking it logs in.
pub async fn store_secret(
    Authenticated(user): Me,
    Params(alias): Params<String>,
    Valid(input): Valid<servers::Secret>,
) -> laravel::Result<Json<Value>> {
    let host = ssh_config::host(&alias)?;
    secrets::put(Some(user.id), &host, &input.secret).await?;
    if let Err(error) = ssh(&user).connect(&host.alias).await {
        secrets::forget(Some(user.id), &host).await?;
        return Err(error);
    }

    Ok(Json(json!({ "ok": true })))
}

pub async fn forget_secret(Authenticated(user): Me, Params(alias): Params<String>) -> laravel::Result<Json<Value>> {
    secrets::forget(Some(user.id), &ssh_config::host(&alias)?).await?;

    Ok(Json(json!({ "ok": true })))
}

pub async fn overview(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::overview(&ssh(&user), &host).await?))
}

pub async fn test(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::test(&ssh(&user), &host).await?))
}

#[laravel::query]
pub struct ServiceQuery {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    service: String,
}

#[laravel::query]
pub struct AppQuery {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    app: String,
}

#[laravel::query]
pub struct LogQuery {
    #[validate(required, regex(r"\A[0-9]{9,}-[a-z0-9_-]+\.log\z"))]
    log: String,
}

pub async fn logs(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<ServiceQuery>,
) -> laravel::Result<Json<Value>> {
    let input = servers::Service { service: input.service };
    Ok(Json(servers::logs(&ssh(&user), &host, &input).await?))
}

/// Log in first (a missing password must answer 401 JSON), then stream the job's raw output.
async fn stream(user: &User, host: String, job: Job) -> laravel::Result<Response> {
    let ssh = ssh(user);
    ssh.connect(&host).await?;
    let mut output = servers::start_job(ssh, host, job);

    Ok(Streamed::channel(async move |sender| {
        while let Some(chunk) = output.recv().await {
            sender.send(chunk).await?;
        }
        Ok(())
    })
    .content_type("text/plain; charset=UTF-8")
    .into_response()
    .with_header("X-Accel-Buffering", "no")
    .with_header("Cache-Control", "no-cache"))
}

pub async fn deploy(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::Deploy>,
) -> laravel::Result<Response> {
    let job = servers::deploy(&host, &input)?;
    stream(&user, host, job).await
}

pub async fn rollback(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::Rollback>,
) -> laravel::Result<Response> {
    let job = servers::rollback(&host, &input)?;
    stream(&user, host, job).await
}

pub async fn unrelease(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::AppName>,
) -> laravel::Result<Response> {
    let job = servers::unrelease(&host, &input)?;
    stream(&user, host, job).await
}

pub async fn db_migrate(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::DbMigrate>,
) -> laravel::Result<Response> {
    let job = servers::db_migrate(&host, &input)?;
    stream(&user, host, job).await
}

/// Dangerous commands answer 409 with the reasons until the request repeats them with confirm = host alias.
pub async fn exec(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::Exec>,
) -> laravel::Result<Response> {
    match servers::exec(&host, &input)? {
        Ok(job) => stream(&user, host, job).await,
        Err(reasons) => Ok((
            StatusCode::CONFLICT,
            Json(json!({ "needs_confirm": true, "reasons": reasons })),
        )
            .into_response()),
    }
}

pub async fn deploy_log(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<LogQuery>,
) -> laravel::Result<Json<Value>> {
    let input = servers::DeployLog { log: input.log };
    Ok(Json(servers::deploy_log(&ssh(&user), &host, &input).await?))
}

pub async fn history(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<AppQuery>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(
        servers::history(&ssh(&user), &host, &servers::AppName { app: input.app }).await?,
    ))
}

/// The URL and secret to paste into the repo's GitHub webhook.
pub async fn webhook(Params(host): Params<String>, Query(input): Query<AppQuery>) -> laravel::Result<Json<Value>> {
    ssh_config::host(&host)?;
    let url = route!(crate::http::handlers::hooks::push, (&host, &input.app))?;

    Ok(Json(
        json!({ "url": url, "secret": servers::webhook_secret(&host, &input.app) }),
    ))
}

pub async fn git_pull(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::GitPull>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::git_pull(&ssh(&user), &host, &input).await?))
}

pub async fn backup(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::AppName>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::backup(&ssh(&user), &host, &input).await?))
}

/// GET reports whether the daily backup is on.
pub async fn backup_status(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<AppQuery>,
) -> laravel::Result<Json<Value>> {
    let input = servers::BackupSchedule {
        app: input.app,
        enabled: None,
    };
    Ok(Json(servers::backup_schedule(&ssh(&user), &host, &input).await?))
}

pub async fn backup_schedule(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::BackupSchedule>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::backup_schedule(&ssh(&user), &host, &input).await?))
}

pub async fn health(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::health(&ssh(&user), &host).await?))
}

pub async fn app_candidates(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::app_candidates(&ssh(&user), &host).await?))
}

#[laravel::input]
#[validate(authenticated)]
pub struct ArchiveUpload {
    archive: Option<UploadedFile>,
}

/// The new app's fields, and with source=upload also the archive.
pub async fn store_app(
    Authenticated(user): Me,
    Params(host): Params<String>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let input: servers::NewApp = request.validate().await?;
    // validate() again, not parse(): parse() leaves files out
    let upload: ArchiveUpload = request.validate().await?;
    let archive = upload.archive.as_ref().map(|file| servers::Archive {
        path: file.path().to_owned(),
        name: file.client_name().to_owned(),
    });
    if input.source == "upload" && archive.is_none() {
        invalid!(archive => "The archive field is required.");
    }

    Ok(Json(servers::store_app(&ssh(&user), &host, &input, archive).await?))
}

pub async fn update_apps_list(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<servers::AppsList>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::update_apps_list(&ssh(&user), &host, &input).await?))
}

pub async fn upload_stack_sh(
    Authenticated(user): Me,
    Valid(mut input): Valid<servers::StackShUpload>,
) -> laravel::Result<Json<Value>> {
    input.hosts.sort();
    input.hosts.dedup();
    Ok(Json(servers::upload_stack_sh(&ssh(&user), &input).await?))
}

pub async fn stack_sh_status(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::stack_sh_status(&ssh(&user), &host).await?))
}

pub async fn repair_stack_sh(Authenticated(user): Me, Params(host): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(servers::repair_stack_sh(&ssh(&user), &host).await?))
}
