//! The MCP servers set up in the AI tools on this machine, read from each tool's own config file. Read-only. Tokens
//! never leave the file: of env/headers only the names are sent to the page.

use std::path::Path;

use regex::Regex;
use serde_json::{Map, Value, json};

pub fn detect(home: &str) -> Vec<Value> {
    let app_data = if cfg!(windows) {
        format!("{home}/AppData/Roaming")
    } else if cfg!(target_os = "macos") {
        format!("{home}/Library/Application Support")
    } else {
        format!("{home}/.config")
    };
    // provider, config file, key holding the servers
    let sources = [
        ("Claude Code", format!("{home}/.claude.json"), "mcpServers"),
        (
            "Claude Desktop",
            format!("{app_data}/Claude/claude_desktop_config.json"),
            "mcpServers",
        ),
        ("Cursor", format!("{home}/.cursor/mcp.json"), "mcpServers"),
        ("VS Code (Copilot)", format!("{app_data}/Code/User/mcp.json"), "servers"),
        (
            "Windsurf",
            format!("{home}/.codeium/windsurf/mcp_config.json"),
            "mcpServers",
        ),
        ("Gemini CLI", format!("{home}/.gemini/settings.json"), "mcpServers"),
    ];

    let mut providers: Vec<Value> = sources
        .into_iter()
        .map(|(name, file, key)| {
            // ponytail: plain JSON only; a config with // comments (JSONC) reads as empty. Strip comments if that bites.
            let json: Value = std::fs::read_to_string(&file)
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default();
            let of = |value: &Value, scope: &str| -> Vec<Value> {
                value[key]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(n, s)| server(n, s, scope))
                    .collect()
            };
            let mut servers = of(&json, "");
            // Claude Code also keeps servers per project folder
            for (project, settings) in json["projects"].as_object().into_iter().flatten() {
                servers.extend(of(settings, project));
            }
            let found = Path::new(&file).is_file();
            json!({ "name": name, "file": file, "found": found, "servers": servers })
        })
        .collect();

    let file = format!("{home}/.codex/config.toml");
    let servers = std::fs::read_to_string(&file)
        .map(|text| codex(&text))
        .unwrap_or_default();
    let found = Path::new(&file).is_file();
    providers.push(json!({ "name": "Codex", "file": file, "found": found, "servers": servers }));
    providers
}

/// Codex is TOML: [mcp_servers.<name>] tables.
// ponytail: regex for command/url/args only, not a TOML parser; swap in one if Codex configs get fancier.
fn codex(text: &str) -> Vec<Value> {
    let header = Regex::new(r#"^\[mcp_servers\.(?:"([^"]+)"|([^"\].]+))\]"#).expect("valid regex");
    let string = Regex::new(r#"(?m)^(command|url)\s*=\s*["'](.*)["']\s*$"#).expect("valid regex");
    let args = Regex::new(r"(?ms)^args\s*=\s*\[(.*?)\]").expect("valid regex");
    let quoted = Regex::new(r#"["']([^"']*)["']"#).expect("valid regex");

    let mut tables: Vec<(Option<String>, String)> = Vec::new();
    for line in text.lines() {
        if line.starts_with('[') {
            let name = header
                .captures(line)
                .and_then(|m| m.get(1).or(m.get(2)))
                .map(|n| n.as_str().to_owned());
            tables.push((name, String::new()));
        } else if let Some((_, body)) = tables.last_mut() {
            body.push_str(line);
            body.push('\n');
        }
    }

    tables
        .into_iter()
        .filter_map(|(name, body)| {
            let name = name?;
            let mut s = Map::new();
            for m in string.captures_iter(&body) {
                s.insert(m[1].to_owned(), m[2].into());
            }
            if let Some(m) = args.captures(&body) {
                s.insert(
                    "args".into(),
                    quoted.captures_iter(&m[1]).map(|a| a[1].to_owned()).collect(),
                );
            }
            Some(server(&name, &Value::Object(s), ""))
        })
        .collect()
}

fn server(name: &str, s: &Value, scope: &str) -> Value {
    let url = ["url", "serverUrl", "httpUrl"].iter().find_map(|key| s[*key].as_str());
    let target = match url {
        Some(url) => url.split('?').next().unwrap_or("").to_owned(),
        None => {
            let args = s["args"].as_array().into_iter().flatten().filter_map(Value::as_str);
            let words: Vec<&str> = std::iter::once(s["command"].as_str().unwrap_or(""))
                .chain(args)
                .collect();
            words.join(" ").trim().to_owned()
        }
    };
    // a token can also sit in the args (--token ...) or the URL path: anything long and unbroken is masked
    let target = Regex::new(r"[A-Za-z0-9_\-]{32,}")
        .expect("valid regex")
        .replace_all(&target, "***")
        .into_owned();
    let secrets: Vec<&String> = ["env", "headers"]
        .iter()
        .filter_map(|key| s[*key].as_object())
        .flat_map(Map::keys)
        .collect();

    json!({
        "name": name,
        "scope": scope,
        "transport": if url.is_some() { "http" } else { "stdio" },
        "target": target,
        "secrets": secrets,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn codex_tables_are_read_and_tokens_masked() {
        let toml = "[mcp_servers.gh]\ncommand = \"npx\"\nargs = [\"x\", \"ghp_0123456789012345678901234567890123\"]\n[other]\na = 1\n";
        let servers = super::codex(toml);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["target"], "npx x ***");
    }
}
