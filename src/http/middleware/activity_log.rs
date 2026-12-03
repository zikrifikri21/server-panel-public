//! Every change made through the panel (POST / PUT / PATCH / DELETE): who, which host, which action, the inputs that say
//! what it did. Only the keys below are kept: passwords and file contents never are.

use laravel::http::{Method, Next, Response, middleware};
use laravel::prelude::*;
use serde_json::{Map, Value};

use crate::models::{User, activity};

const KEEP: [&str; 14] = [
    "app", "dir", "folder", "command", "action", "paths", "name", "from", "to", "hosts", "source", "dest", "service",
    "hostname",
];

/// The action's name as the dashboard knows it. None = nothing to record (polling the transfer page only reads).
fn action(method: &Method, uri: &str) -> Option<String> {
    let path = uri.trim_matches('/');
    let name = match path {
        "transfers/poll" => return None,
        "transfers" => "transfers.store".into(),
        "transfers/{transfer}" => "transfers.destroy".into(),
        "stack-sh/upload" => "stack-sh.upload".into(),
        _ => match path.strip_prefix("servers/{host}/") {
            Some("secret") => {
                let verb = if method == Method::DELETE { "forget" } else { "store" };
                format!("servers.secret.{verb}")
            }
            Some("apps") => "servers.apps.store".into(),
            Some(rest) => format!("servers.{}", rest.replace('/', ".")),
            None => path.into(),
        },
    };
    Some(name)
}

#[middleware]
pub async fn log_activity(mut request: Request, next: Next) -> laravel::Result<Response> {
    let method = request.method().clone();
    if matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return Ok(next.run(request).await);
    }
    let uri = request
        .current_route()
        .map(|route| route.uri().to_string())
        .unwrap_or_default();
    let Some(action) = action(&method, &uri) else {
        return Ok(next.run(request).await);
    };
    request.load_input().await?;
    let mut input: Map<String, Value> = match request.parse::<Value>() {
        Ok(Value::Object(input)) => input,
        _ => Map::new(),
    };
    input.retain(|key, value| {
        KEEP.contains(&key.as_str()) && !value.is_null() && value.as_array().is_none_or(|a| !a.is_empty())
    });
    let host = request.route("host").map(str::to_owned);
    let user: Option<User> = request.user().await?;

    // a streamed deploy / command answers 200 before it ends: its exit code is in its output, not here
    let response = next.run(request).await;
    activity::log(
        user.map(|u| u.id),
        host.as_deref(),
        &action,
        input,
        response.status().as_u16(),
    )
    .await?;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_match_the_dashboard_names() {
        let post = |uri| action(&Method::POST, uri);
        assert_eq!(
            post("/servers/{host}/files/write").as_deref(),
            Some("servers.files.write")
        );
        assert_eq!(post("/servers/{host}/git/pull").as_deref(), Some("servers.git.pull"));
        assert_eq!(
            action(&Method::DELETE, "/servers/{host}/secret").as_deref(),
            Some("servers.secret.forget")
        );
        assert_eq!(post("/transfers/poll"), None);
    }
}
