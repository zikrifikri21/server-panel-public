//! The panel as an MCP server over stdio (newline-delimited JSON-RPC), for Claude Code / Claude Desktop:
//!   claude mcp add server-panel -- /path/to/server-panel mcp:serve
//! Every tool is the same service call as the panel's button, so validation, the stack-folder confinement and the
//! dangerous-command confirmation are the panel's own. Runs as a panel user: SSH passwords / passphrases saved in the
//! panel are reused. stdout carries the protocol and nothing else (logs go to stderr).

use laravel::console::{Console, command};
use laravel::validation::{InvalidInput, Validate};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::models::{User, activity};
use crate::services::servers::{self, Job};
use crate::services::ssh::{Ssh, SshError};
use crate::services::{files, ssh_config};

const HOST: (&str, &str) = ("host", "Host alias, from list_servers");

struct Tool {
    name: &'static str,
    description: &'static str,
    arguments: &'static [(&'static str, &'static str)],
    required: &'static [&'static str],
    /// changes something on the server (recorded in the panel's activity list)
    changes: bool,
}

const fn tool(
    name: &'static str,
    description: &'static str,
    arguments: &'static [(&'static str, &'static str)],
    required: &'static [&'static str],
    changes: bool,
) -> Tool {
    Tool {
        name,
        description,
        arguments,
        required,
        changes,
    }
}

const TOOLS: [Tool; 12] = [
    tool(
        "list_servers",
        "Servers the panel manages (Host entries of ~/.ssh/config).",
        &[],
        &[],
        false,
    ),
    tool(
        "overview",
        "One server: uptime, load, memory, disk, the stack folder, apps.list, docker containers, GitHub repos, commits pulled but not deployed yet.",
        &[HOST],
        &["host"],
        false,
    ),
    tool(
        "health",
        "One health sample of a server (CPU, memory, disk, containers).",
        &[HOST],
        &["host"],
        false,
    ),
    tool(
        "test_apps",
        "`stack.sh test`: HTTP status of every app through the stack's nginx.",
        &[HOST],
        &["host"],
        false,
    ),
    tool(
        "logs",
        "Last 200 log lines of one docker compose service.",
        &[HOST, ("service", "Service name, from overview")],
        &["host", "service"],
        false,
    ),
    tool(
        "read_file",
        "Read a text file (up to 2 MB) inside the stack folder. Returns content and sha; write_file needs that sha.",
        &[HOST, ("path", "Absolute path")],
        &["host", "path"],
        false,
    ),
    tool(
        "write_file",
        "Overwrite an existing text file inside the stack folder. Refused when the file changed since read_file.",
        &[
            HOST,
            ("path", "Absolute path"),
            ("content", "The whole new content"),
            ("sha", "sha from read_file"),
        ],
        &["host", "path", "content", "sha"],
        true,
    ),
    tool(
        "git_pull",
        "`git pull --ff-only` in one folder of the stack folder. Does not deploy.",
        &[HOST, ("folder", "Folder name in the stack folder")],
        &["host", "folder"],
        true,
    ),
    tool(
        "deploy",
        "`stack.sh deploy [app]`: build and (re)start one app, or all of them. Can take minutes.",
        &[HOST, ("app", "App name from apps.list; omit for all apps")],
        &["host"],
        true,
    ),
    tool(
        "backup",
        "`stack.sh backup <app>`: dump the app's database to backups/ in the stack folder.",
        &[HOST, ("app", "App name from apps.list")],
        &["host", "app"],
        true,
    ),
    tool(
        "add_app",
        "Add an app to apps.list from a git repo or a folder already in the stack folder. Deploy it afterwards.",
        &[
            HOST,
            ("name", "App name: a-z, 0-9, dash"),
            (
                "type",
                "laravel, ci3, ci4, yii, django, fastapi, flask, streamlit, node, bun or auto",
            ),
            ("domain", "Domain(s), comma separated"),
            ("source", "git or existing"),
            ("repo", "Repo URL (source=git)"),
            ("branch", "Branch (source=git, optional)"),
            ("folder", "Existing folder name (source=existing)"),
            ("options", "Extra apps.list options, e.g. seed=1 (optional)"),
        ],
        &["host", "name", "type", "domain", "source"],
        true,
    ),
    tool(
        "exec",
        "Run a bash command on the server, in the stack folder (up to 10 minutes). A dangerous command (rm -rf, sudo, docker down, drop database, ...) is refused with needs_confirm and the reasons: show them to the user and repeat with confirm only after the user agrees.",
        &[
            HOST,
            ("command", "Bash command"),
            (
                "confirm",
                "The host alias, to confirm a dangerous command the user approved",
            ),
        ],
        &["host", "command"],
        true,
    ),
];

/// Serve the panel as an MCP server over stdio (for Claude)
#[command("mcp:serve")]
pub async fn mcp_serve(
    /// Email of the panel user to act as (default: the first user)
    #[arg(long)]
    user: Option<String>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let found = match &user {
        Some(email) => User::query().filter(User::email.eq(email.as_str())).first().await?,
        None => User::query().oldest(User::id).first().await?,
    };
    let Some(user) = found else {
        console.error("mcp:serve: panel user not found. Register in the panel first, or pass --user=<email>.");
        return Ok(1);
    };

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let message: Value = serde_json::from_str(&line).unwrap_or_default();
        if let Some(reply) = respond(user.id, &message).await {
            println!("{reply}");
        }
    }
    Ok(0)
}

/// One JSON-RPC message in, its reply out (None for a notification).
pub async fn respond(user: i64, message: &Value) -> Option<Value> {
    let id = message.get("id").filter(|id| !id.is_null())?.clone();
    let params = &message["params"];
    let result = match message["method"].as_str().unwrap_or("") {
        "initialize" => Some(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "server-panel", "version": env!("CARGO_PKG_VERSION") },
        })),
        "ping" => Some(json!({})),
        "tools/list" => Some(json!({ "tools": TOOLS.iter().map(schema).collect::<Vec<_>>() })),
        "tools/call" => {
            let args = params["arguments"].as_object().cloned().unwrap_or_default();
            Some(call(user, params["name"].as_str().unwrap_or(""), args).await)
        }
        _ => None,
    };

    Some(match result {
        Some(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        None => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } }),
    })
}

fn schema(tool: &Tool) -> Value {
    let properties: Map<String, Value> = tool
        .arguments
        .iter()
        .map(|(name, description)| {
            (
                (*name).to_owned(),
                json!({ "type": "string", "description": description }),
            )
        })
        .collect();
    json!({
        "name": tool.name,
        "description": tool.description,
        "inputSchema": { "type": "object", "properties": properties, "required": tool.required },
        "annotations": { "readOnlyHint": !tool.changes },
    })
}

async fn call(user: i64, name: &str, args: Map<String, Value>) -> Value {
    let tool = TOOLS.iter().find(|tool| tool.name == name);
    let host = args.get("host").and_then(Value::as_str).unwrap_or("").to_owned();
    let (mut status, mut text) = match tool {
        None => (404, format!("Unknown tool: {name}")),
        Some(_) => match run(user, name, &host, args.clone()).await {
            Ok(done) => done,
            Err(error) => describe(&host, &error),
        },
    };

    if tool.is_some_and(|tool| tool.changes) {
        // same list as the panel's own changes; file contents are never kept
        let mut kept = args;
        for key in ["host", "content", "sha"] {
            kept.remove(key);
        }
        if let Err(error) = activity::log(Some(user), Some(&host), &format!("mcp.{name}"), kept, status).await {
            tracing::error!(error = %error, "activity not recorded");
            status = 500;
        }
    }

    // ponytail: only the tail of a huge output (docker build logs) is sent; page it if the head is ever needed
    if text.len() > 60000 {
        let mut start = text.len() - 60000;
        while !text.is_char_boundary(start) {
            start += 1;
        }
        text = format!("[output cut, last part only]\n{}", &text[start..]);
    }

    json!({ "content": [{ "type": "text", "text": text }], "isError": status >= 400 })
}

fn describe(host: &str, error: &laravel::Error) -> (u16, String) {
    if let Some(invalid) = error.downcast_ref::<InvalidInput>() {
        let messages: Vec<&str> = invalid.errors().values().flatten().map(String::as_str).collect();
        return (422, messages.join("\n"));
    }
    if let Some(ssh) = error.downcast_ref::<SshError>() {
        let hint = if ssh.needs_secret {
            format!(" Open the panel (server {host}) and save it there; this tool cannot ask for it.")
        } else {
            String::new()
        };
        return (502, format!("{}{hint}", ssh.message));
    }
    (error.status().as_u16(), error.to_string())
}

/// The tool's arguments as the panel's own validated input.
async fn input<T: DeserializeOwned + Validate + Send + Sync>(args: Map<String, Value>) -> laravel::Result<T> {
    let input: T = serde_json::from_value(Value::Object(args))
        .map_err(|error| laravel::abort_with(422, format!("Invalid arguments: {error}")))?;
    input.validate().await?;
    Ok(input)
}

/// A service answer as (status, text): its `output`, or the whole thing as JSON.
fn answer(data: Value) -> (u16, String) {
    let status = if data["ok"] == Value::Bool(false) { 500 } else { 200 };
    let text = match data["output"].as_str() {
        Some(output) => output.to_owned(),
        None => serde_json::to_string_pretty(&data).unwrap_or_default(),
    };
    (status, text)
}

/// deploy / exec stream to the browser: collect instead.
async fn collect(ssh: Ssh, host: &str, job: Job) -> laravel::Result<(u16, String)> {
    ssh.connect(host).await?;
    let mut output = servers::start_job(ssh, host.to_owned(), job);
    let mut all = Vec::new();
    while let Some(chunk) = output.recv().await {
        all.extend(chunk);
    }
    let text = servers::strip_ansi(&String::from_utf8_lossy(&all)).trim().to_owned();
    let status = if text.ends_with("[selesai, exit 0]") { 200 } else { 500 };
    Ok((status, text))
}

async fn run(user: i64, name: &str, host: &str, args: Map<String, Value>) -> laravel::Result<(u16, String)> {
    let ssh = Ssh { user: Some(user) };
    if name != "list_servers" {
        ssh_config::host(host)?;
    }
    Ok(match name {
        // identity (a key path on this computer) is not serialized: it is of no use to the model
        "list_servers" => (200, serde_json::to_string_pretty(&ssh_config::hosts())?),
        "overview" => answer(servers::overview(&ssh, host).await?),
        "health" => answer(servers::health(&ssh, host).await?),
        "test_apps" => answer(servers::test(&ssh, host).await?),
        "logs" => answer(servers::logs(&ssh, host, &input::<servers::Service>(args).await?).await?),
        "read_file" => answer(files::read(&ssh, host, &input::<files::FilePath>(args).await?).await?),
        "write_file" => match files::write(&ssh, host, &input::<files::WriteFile>(args).await?).await? {
            Some(saved) => answer(saved),
            None => (
                409,
                "The file changed on the server since it was read. read_file again.".to_owned(),
            ),
        },
        "git_pull" => answer(servers::git_pull(&ssh, host, &input::<servers::GitPull>(args).await?).await?),
        "deploy" => {
            let job = servers::deploy(host, &input::<servers::Deploy>(args).await?)?;
            collect(ssh, host, job).await?
        }
        "backup" => answer(servers::backup(&ssh, host, &input::<servers::AppName>(args).await?).await?),
        "add_app" => answer(servers::store_app(&ssh, host, &input::<servers::NewApp>(args).await?, None).await?),
        _ => match servers::exec(host, &input::<servers::Exec>(args).await?)? {
            Ok(job) => collect(ssh, host, job).await?,
            Err(reasons) => (409, json!({ "needs_confirm": true, "reasons": reasons }).to_string()),
        },
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_required_argument_is_described() {
        for tool in &super::TOOLS {
            for required in tool.required {
                assert!(
                    tool.arguments.iter().any(|(name, _)| name == required),
                    "{}: {required}",
                    tool.name
                );
            }
        }
    }
}
