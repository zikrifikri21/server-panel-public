//! Notification / backup targets edited on the Notifikasi page: kept in storage/app/notify.json and laid over the .env
//! values. A key present in the file wins over .env, an empty string switches it off.

use serde_json::{Map, Value};

use crate::config::panel::panel;

pub const KEYS: [&str; 4] = ["wa_to", "notify_mail", "notify_url", "backup_rclone"];

fn load() -> Map<String, Value> {
    std::fs::read_to_string(panel().state_path("notify.json"))
        .ok()
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default()
}

/// The effective value, "" when off.
pub fn value(key: &str) -> String {
    if let Some(Value::String(value)) = load().get(key) {
        return value.clone();
    }
    let env = panel();
    match key {
        "wa_to" => env.wa_to,
        "notify_mail" => env.notify_mail,
        "notify_url" => env.notify_url,
        "backup_rclone" => env.backup_rclone,
        _ => None,
    }
    .unwrap_or_default()
}

pub fn save(values: &[(&str, Option<&str>)]) -> laravel::Result<()> {
    let mut data = load();
    for (key, value) in values {
        data.insert((*key).to_owned(), value.unwrap_or("").trim().into());
    }
    std::fs::write(panel().state_path("notify.json"), serde_json::to_string_pretty(&data)?)?;
    Ok(())
}
