//! Dashboard, documentation and the MCP page.

use laravel::inertia::{self, Page, props};
use serde_json::{Value, json};

use crate::config::panel::{base_path, panel};
use crate::models::activity;
use crate::services::{mcp, ssh_config};

/// Panel activity and a picker for one server's live health (loaded only once picked).
pub async fn dashboard() -> laravel::Result<Page> {
    let hosts: Vec<Value> = ssh_config::hosts()
        .iter()
        .map(|h| json!({ "alias": h.alias, "user": h.user, "hostname": h.hostname, "port": h.port }))
        .collect();
    let activities = activity::latest().await?;

    Ok(inertia::render("dashboard", props! { hosts, activities }))
}

/// This app's own README.md, shown inside the panel so it works offline.
pub async fn docs() -> Page {
    let readme = std::fs::read_to_string(base_path("README.md")).ok();

    inertia::render("docs", props! { readme })
}

/// The MCP servers already set up in the AI tools on this machine, and how to add the panel itself.
pub async fn mcp_page() -> laravel::Result<Page> {
    let providers = mcp::detect(&panel().home());
    let exe = std::env::current_exe()?.display().to_string();
    let connect = format!("claude mcp add --scope user server-panel -- \"{exe}\" mcp:serve");

    Ok(inertia::render("mcp", props! { providers, connect }))
}
