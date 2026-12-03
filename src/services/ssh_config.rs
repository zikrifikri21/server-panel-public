//! Reads Host blocks from an OpenSSH client config. Wildcard patterns and Match blocks are skipped.

use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;

use crate::config::panel::panel;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Host {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    #[serde(skip)]
    pub identity: Option<String>,
}

pub fn hosts() -> Vec<Host> {
    let path = panel().ssh_config();
    match std::fs::read_to_string(&path) {
        Ok(content) => parse(&content, &path),
        Err(_) => Vec::new(),
    }
}

pub fn find(alias: &str) -> Option<Host> {
    hosts().into_iter().find(|host| host.alias == alias)
}

/// The host, or a 404 naming it.
pub fn host(alias: &str) -> laravel::Result<Host> {
    find(alias).ok_or_else(|| laravel::abort_with(404, format!("Host '{alias}' tidak ada di ssh config")))
}

pub fn parse(content: &str, path: &Path) -> Vec<Host> {
    let comment = regex::Regex::new(r"\s#.*$|^#.*$").expect("valid regex");
    let line_re = regex::Regex::new(r"^(\S+?)\s*[=\s]\s*(.+)$").expect("valid regex");
    // "~/.ssh/key" relative to the folder holding the config (…/.ssh)
    let home = path
        .parent()
        .and_then(Path::parent)
        .map(|p| p.display().to_string())
        .unwrap_or_default();

    let mut hosts: Vec<Host> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    for raw in content.lines() {
        let line = comment.replace_all(raw, "");
        let Some(m) = line_re.captures(line.trim()) else {
            continue;
        };
        let key = m[1].to_lowercase();
        let value = m[2].trim_matches([' ', '\t', '"']).to_owned();

        if key == "host" || key == "match" {
            current.clear();
            if key == "host" {
                for alias in value.split_whitespace().filter(|a| !a.contains(['*', '?', '!'])) {
                    let host = Host {
                        alias: alias.into(),
                        hostname: alias.into(),
                        user: String::new(),
                        port: 22,
                        identity: None,
                    };
                    let index = match hosts.iter().position(|h| h.alias == alias) {
                        Some(i) => {
                            hosts[i] = host;
                            i
                        }
                        None => {
                            hosts.push(host);
                            hosts.len() - 1
                        }
                    };
                    current.push(index);
                }
            }
            continue;
        }

        for &i in &current {
            let host = &mut hosts[i];
            match key.as_str() {
                "hostname" => host.hostname = value.clone(),
                "user" => host.user = value.clone(),
                "port" => host.port = value.parse().unwrap_or(22),
                "identityfile" => {
                    host.identity.get_or_insert_with(|| match value.strip_prefix('~') {
                        Some(rest) if rest.starts_with(['/', '\\']) => format!("{home}{rest}"),
                        _ => value.clone(),
                    });
                }
                _ => {}
            }
        }
    }
    hosts
}

/// A private key with a passphrase, read from its header (OpenSSH: ciphername not "none"; PEM: "ENCRYPTED").
pub fn encrypted(key: &str) -> bool {
    let Some((_, rest)) = key.split_once("-----BEGIN OPENSSH PRIVATE KEY-----") else {
        return key.contains("ENCRYPTED");
    };
    let body: String = rest.split("-----END").next().unwrap_or("").split_whitespace().collect();
    let bin = STANDARD.decode(body).unwrap_or_default();
    // "openssh-key-v1\0", then the cipher name as uint32 length + bytes
    if !bin.starts_with(b"openssh-key-v1\0") || bin.len() < 19 {
        return false;
    }
    let len = u32::from_be_bytes([bin[15], bin[16], bin[17], bin[18]]) as usize;
    bin.get(19..19 + len) != Some(b"none".as_slice())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_read_and_wildcards_skipped() {
        let hosts = parse(
            "# c\nHost web *.internal\n  HostName 10.0.0.1 # main\n  User=deploy\n  Port 2222\n  IdentityFile \"~/.ssh/id\"\nHost *\n  User nobody\n",
            Path::new("/home/u/.ssh/config"),
        );
        assert_eq!(hosts.len(), 1);
        let web = &hosts[0];
        assert_eq!(
            (web.alias.as_str(), web.hostname.as_str(), web.user.as_str(), web.port),
            ("web", "10.0.0.1", "deploy", 2222)
        );
        assert_eq!(web.identity.as_deref(), Some("/home/u/.ssh/id"));
    }

    #[test]
    fn passphrase_is_read_from_the_key_header() {
        let key = |cipher: &str| {
            let mut bin = b"openssh-key-v1\0".to_vec();
            bin.extend((cipher.len() as u32).to_be_bytes());
            bin.extend(cipher.as_bytes());
            format!(
                "-----BEGIN OPENSSH PRIVATE KEY-----\n{}\n-----END OPENSSH PRIVATE KEY-----",
                STANDARD.encode(bin)
            )
        };
        assert!(encrypted(&key("aes256-ctr")));
        assert!(!encrypted(&key("none")));
        assert!(encrypted("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED"));
    }
}
