//! The file card and the code editor (/servers/{host}/files/*), see services::files.

use laravel::auth::Authenticated;
use laravel::http::{StatusCode, Streamed, UploadedFile};
use laravel::prelude::*;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

use crate::http::handlers::ssh;
use crate::models::User;
use crate::services::files;

type Me = Authenticated<User>;

pub async fn download(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<files::Download>,
    request: Request,
) -> laravel::Result<Response> {
    let download = files::download(&ssh(&user), &host, &input, request.header("range")).await?;
    let status = StatusCode::from_u16(download.status)?;
    let mut child = download.child;
    let mut stdout = child.stdout.take().expect("piped");

    let mut response = Streamed::channel(async move |sender| {
        // the child is killed with this future when the browser goes away
        let _child = child;
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let n = stdout.read(&mut buffer).await?;
            if n == 0 {
                return Ok(());
            }
            sender.send(buffer[..n].to_vec()).await?;
        }
    })
    .into_response()
    .with_status(status);
    for (name, value) in download.headers {
        response = response.with_header(name, value);
    }

    Ok(response)
}

pub async fn read(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<files::FilePath>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(files::read(&ssh(&user), &host, &input).await?))
}

pub async fn write(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<files::WriteFile>,
) -> laravel::Result<Response> {
    Ok(match files::write(&ssh(&user), &host, &input).await? {
        Some(saved) => Json(saved).into_response(),
        None => (
            StatusCode::CONFLICT,
            Json(json!({
                "message": "File sudah berubah di server sejak dibuka. Muat ulang dulu (perubahan Anda tetap di editor).",
                "conflict": true,
            })),
        )
            .into_response(),
    })
}

pub async fn op(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<files::FileOp>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(files::op(&ssh(&user), &host, &input).await?))
}

pub async fn move_item(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<files::Move>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(files::move_item(&ssh(&user), &host, &input).await?))
}

#[laravel::input]
#[validate(authenticated)]
pub struct Upload {
    #[validate(required)]
    dir: String,
    #[validate(required)]
    paths: Vec<String>,
    #[serde(default)]
    files: Vec<UploadedFile>,
}

pub async fn upload(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Valid(input): Valid<Upload>,
) -> laravel::Result<Json<Value>> {
    let files: Vec<_> = input.files.iter().map(|file| file.path().to_owned()).collect();
    Ok(Json(
        files::upload(&ssh(&user), &host, &input.dir, &input.paths, &files).await?,
    ))
}

pub async fn tree(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<files::TreePath>,
) -> laravel::Result<Json<Value>> {
    Ok(Json(files::tree(&ssh(&user), &host, &input).await?))
}
