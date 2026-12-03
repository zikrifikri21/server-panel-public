//! Every change made through the panel or its MCP server, for the dashboard's list.

use laravel::db::{self, FromRow};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(FromRow, Serialize)]
pub struct Activity {
    pub id: i64,
    pub host: Option<String>,
    pub action: String,
    pub detail: Option<String>,
    pub status: i32,
    pub created_at: String,
    pub user: Option<String>,
}

pub async fn latest() -> laravel::Result<Vec<Activity>> {
    db::query!(
        "SELECT a.id, a.host, a.action, a.detail, a.status, CAST(a.created_at AS TEXT) AS created_at, u.name AS user \
         FROM activities a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 100"
    )
    .select_as::<Activity>()
    .await
}

pub async fn log(
    user_id: Option<i64>,
    host: Option<&str>,
    action: &str,
    input: Map<String, Value>,
    status: u16,
) -> laravel::Result<()> {
    let detail = (!input.is_empty()).then(|| Value::Object(input).to_string().chars().take(2000).collect::<String>());
    let status = i32::from(status);
    // ponytail: grows forever; prune (e.g. older than 90 days) once it gets big
    db::query!(
        "INSERT INTO activities (user_id, host, action, detail, status) VALUES ({user_id}, {host}, {action}, {detail}, {status})"
    )
    .insert()
    .await?;
    Ok(())
}
