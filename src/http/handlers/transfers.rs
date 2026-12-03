//! Server-to-server copies: rsync runs inside tmux on the source server, so it keeps going when this panel (or the
//! laptop) is off. The source authenticates to the destination with its own key (~/.ssh/panel_transfer), added to the
//! destination's authorized_keys on first use.

use laravel::auth::Authenticated;
use laravel::http::StatusCode;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;
use regex::Regex;
use serde_json::{Value, json};

use crate::http::handlers::ssh;
use crate::models::{Transfer, User};
use crate::services::ssh::{Source, Ssh, SshError, quote};
use crate::services::{servers, ssh_config};

type Me = Authenticated<User>;

pub async fn index(Authenticated(user): Me) -> laravel::Result<Page> {
    let hosts = servers::all_host_props(Some(user.id)).await?;
    let transfers = Transfer::query().latest(Transfer::created_at).limit(50).get().await?;

    Ok(inertia::render("transfers/index", props! { hosts, transfers }))
}

#[laravel::query]
pub struct BrowseQuery {
    #[validate(max_length(1024), regex(r"\A/[^\x00]*\z"))]
    path: Option<String>,
}

/// One folder level: folders first, then files. Without a path: the stack folder, else $HOME.
pub async fn browse(
    Authenticated(user): Me,
    Params(host): Params<String>,
    Query(input): Query<BrowseQuery>,
) -> laravel::Result<Json<Value>> {
    let info = ssh_config::host(&host)?;
    let start = match &input.path {
        Some(path) => quote(path),
        None => quote(&format!("/var/www/{}", info.user)),
    };
    let script = format!(
        "cd {start} 2>/dev/null || cd \"$HOME\" || exit 1\npwd\nfind . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%TY-%Tm-%Td %TH:%TM\\t%m\\t%u:%g\\t%f\\n' 2>/dev/null\n"
    );
    let out = ssh(&user).run(&host, &script, 30).await?.output.replace('\r', "");

    let mut lines = out.trim().split('\n');
    let cwd = lines.next().unwrap_or("").to_owned();
    let mut entries: Vec<(bool, String, Value)> = lines
        .filter_map(|line| {
            let [kind, size, modified, mode, owner, name] = line.splitn(6, '\t').collect::<Vec<_>>()[..] else {
                return None;
            };
            let kind = match kind {
                "d" => "dir",
                "l" => "link",
                _ => "file",
            };
            let size = size.parse::<i64>().unwrap_or(0);
            let entry =
                json!({ "type": kind, "size": size, "modified": modified, "mode": mode, "owner": owner, "name": name });
            Some((kind != "dir", name.to_lowercase(), entry))
        })
        .collect();
    entries.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let entries: Vec<Value> = entries.into_iter().map(|(.., entry)| entry).collect();

    Ok(Json(json!({ "path": cwd, "entries": entries })))
}

#[laravel::input]
#[validate(authenticated)]
pub struct StoreTransfer {
    #[validate(required)]
    source_host: String,
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"), not_one_of("/"))]
    source_path: String,
    #[validate(required)]
    dest_host: String,
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"))]
    dest_path: String,
}

macro_rules! fail {
    ($($message:tt)*) => {
        invalid!(transfer => format!($($message)*))
    };
}

pub async fn store(Authenticated(user): Me, Valid(data): Valid<StoreTransfer>) -> laravel::Result<Response> {
    let ssh = ssh(&user);
    let Some(src) = ssh_config::find(&data.source_host) else {
        fail!("Host '{}' tidak ada di ssh config", data.source_host)
    };
    let Some(dst) = ssh_config::find(&data.dest_host) else {
        fail!("Host '{}' tidak ada di ssh config", data.dest_host)
    };

    let check = "for t in tmux rsync stdbuf; do command -v $t >/dev/null || echo \"$t\"; done";
    let missing = ssh.run(&src.alias, check, 30).await?.output.trim().to_owned();
    if !missing.is_empty() {
        fail!(
            "Belum terpasang di {}: {missing} (sudo apt install tmux rsync)",
            src.alias
        );
    }

    let dest = format!("{}/", data.dest_path.trim_end_matches('/'));
    let (rsh, target) = if src.alias == dst.alias {
        (String::new(), quote(&dest))
    } else {
        let no = ssh
            .run(&dst.alias, "command -v rsync >/dev/null || echo no", 30)
            .await?
            .output;
        if !no.trim().is_empty() {
            fail!("rsync belum terpasang di {} (sudo apt install rsync)", dst.alias);
        }
        trust(&ssh, &src.alias, &dst.alias).await?;
        let rsh = format!(
            "-e \"ssh -i $HOME/.ssh/panel_transfer -p {} -o BatchMode=yes -o StrictHostKeyChecking=accept-new\" ",
            dst.port
        );
        (rsh, quote(&format!("{}@{}:{dest}", dst.user, dst.hostname)))
    };

    let session = format!("panel-xfer-{}", laravel::str::random(10).to_lowercase());
    let home = ssh
        .run(&src.alias, "mkdir -p \"$HOME/.panel-transfers\" && echo \"$HOME\"", 30)
        .await?
        .output;
    let script = format!("{}/.panel-transfers/{session}.sh", home.trim());

    // -s: paths with spaces are not split by the remote shell; no trailing "/" on the source = copy the folder itself.
    let body = format!(
        "#!/bin/bash\nLOG=\"$HOME/.panel-transfers/{session}.log\"\nrsync -a -s --no-inc-recursive --info=progress2 {rsh}-- {} {target} 2>&1 | stdbuf -oL tr \"\\r\" \"\\n\" > \"$LOG\"\necho \"PANEL_EXIT:${{PIPESTATUS[0]}}\" >> \"$LOG\"\n",
        quote(data.source_path.trim_end_matches('/')),
    );
    ssh.put(&src.alias, &script, Source::Bytes(body.as_bytes())).await?;

    let start = format!(
        "tmux new-session -d -s {session} bash {} && echo started",
        quote(&script)
    );
    let started = ssh.run(&src.alias, &start, 30).await?;
    if started.output.trim() != "started" {
        fail!("tmux gagal dijalankan: {}", started.output);
    }

    let transfer = create!(Transfer {
        source_host: &data.source_host,
        source_path: &data.source_path,
        dest_host: &data.dest_host,
        dest_path: &data.dest_path,
        session: &session,
    })
    .await?;

    Ok((StatusCode::CREATED, Json(transfer)).into_response())
}

/// Let the source log in to the destination with its panel_transfer key (created on first use).
async fn trust(ssh: &Ssh, source: &str, dest: &str) -> laravel::Result<()> {
    let create = "[ -f \"$HOME/.ssh/panel_transfer\" ] || { mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\" && ssh-keygen -q -t ed25519 -N \"\" -C \"server-panel transfer\" -f \"$HOME/.ssh/panel_transfer\"; }\ncat \"$HOME/.ssh/panel_transfer.pub\"";
    let public = ssh.run(source, create, 30).await?.output.trim().to_owned();
    let re = Regex::new(r"^(ssh-ed25519 [A-Za-z0-9+/=]+) [^\n]*$").expect("valid regex");
    let Some(key) = re.captures(&public).map(|m| m[1].to_owned()) else {
        fail!("Key transfer di {source} tidak bisa dibuat: {public}");
    };

    let q = quote(&public);
    let script = [
        "f=\"$HOME/.ssh/authorized_keys\"".to_owned(),
        "mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\" && touch \"$f\" && chmod 600 \"$f\" || exit 1".to_owned(),
        // An append onto a file without a final newline glues the key to the previous key's line: split it off.
        format!("sed -i 's#\\(.\\)\\({key}\\)#\\1\\n\\2#' \"$f\""),
        "[ -z \"$(tail -c1 \"$f\")\" ] || echo >> \"$f\"".to_owned(),
        format!("grep -qxF {q} \"$f\" || echo {q} >> \"$f\""),
        format!("grep -qxF {q} \"$f\" && echo trusted"),
    ]
    .join("\n");
    let out = ssh.run(dest, &script, 30).await?.output;
    if out.trim() != "trusted" {
        fail!("Key transfer tidak bisa didaftarkan di {dest}: {out}");
    }
    Ok(())
}

#[laravel::input]
#[validate(authenticated)]
pub struct Poll {
    #[validate(required, max_items(50))]
    ids: Vec<i64>,
}

/// Refresh progress of the given running transfers from their logs on the source servers.
pub async fn poll(Authenticated(user): Me, Valid(input): Valid<Poll>) -> laravel::Result<Response> {
    let ssh = ssh(&user);
    let mut transfers = Transfer::query().filter(Transfer::id.is_in(input.ids)).get().await?;
    for transfer in transfers.iter_mut() {
        if transfer.status == "running" {
            refresh(&ssh, transfer).await?;
        }
    }

    Ok(Json(transfers).into_response())
}

pub async fn destroy(Authenticated(user): Me, Params(id): Params<i64>) -> laravel::Result<Response> {
    let mut transfer = Transfer::find_or_fail(id).await?;
    if transfer.status == "running" {
        let kill = format!("tmux kill-session -t {} 2>/dev/null; true", quote(&transfer.session));
        ssh(&user).run(&transfer.source_host, &kill, 30).await?;
        update!(transfer {
            status: "cancelled",
            detail: "Dibatalkan dari panel"
        })
        .await?;
    }

    Ok(Json(transfer).into_response())
}

/// What the tail of an rsync progress log says: (percent, that line) and the exit code once it ended.
fn parse_log(log: &str) -> (Option<(i32, String)>, Option<i32>) {
    let progress = Regex::new(r"^[\d,.]+\w*\s+(\d+)%\s+(\S+)\s+(\S+)").expect("valid regex");
    let lines: Vec<&str> = log.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
    let latest = lines.iter().rev().find_map(|line| {
        progress
            .captures(line)
            .map(|m| (m[1].parse().unwrap_or(0), (*line).to_owned()))
    });
    let exit = lines
        .iter()
        .rev()
        .find_map(|l| l.strip_prefix("PANEL_EXIT:")?.parse().ok());
    (latest, exit)
}

async fn refresh(ssh: &Ssh, transfer: &mut Transfer) -> laravel::Result<()> {
    let log_path = format!("\"$HOME/.panel-transfers/{}.log\"", transfer.session);
    let script = format!(
        "tail -n 30 {log_path} 2>/dev/null\necho @@alive; tmux has-session -t {} 2>/dev/null && echo yes",
        transfer.session
    );
    let out = match ssh.run(&transfer.source_host, &script, 30).await {
        Ok(result) => result.output.replace('\r', ""),
        Err(error) if error.downcast_ref::<SshError>().is_some() => {
            transfer.detail = Some(format!("Tidak bisa dicek: {error}"));
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    let (log, alive) = out.split_once("@@alive").unwrap_or((&out, ""));
    let (latest, exit) = parse_log(log);

    let mut status = transfer.status.clone();
    let mut progress = transfer.progress;
    let mut detail = transfer.detail.clone();
    if let Some((percent, line)) = latest {
        progress = percent;
        detail = Some(line);
    }
    if let Some(exit) = exit {
        // 24 = files vanished while copying (a live folder): the rest arrived, so it is not a failure
        if matches!(exit, 0 | 24) {
            status = "done".into();
            progress = 100;
        } else {
            status = "failed".into();
            // The 30-line tail is usually all progress; errors printed mid-transfer are buried, so grep the whole log.
            let grep = format!("grep -vE \"[0-9]+%|^PANEL_EXIT\" {log_path} 2>/dev/null | tail -n 5");
            let all = ssh
                .run(&transfer.source_host, &grep, 30)
                .await?
                .output
                .replace('\r', "");
            let errors: Vec<&str> = all.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
            let last = errors[errors.len().saturating_sub(3)..].join(" | ");
            detail = Some(if last.is_empty() {
                format!("rsync exit {exit}")
            } else {
                last
            });
        }
    } else if !alive.contains("yes") {
        status = "failed".into();
        detail = Some("Sesi tmux berhenti tanpa status (server restart?)".into());
    }

    let detail = detail.map(|d| d.chars().take(500).collect::<String>());
    update!(transfer {
        status: status,
        progress: progress,
        detail: detail,
        exit_code: exit
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn rsync_log_gives_progress_and_exit() {
        let (latest, exit) = super::parse_log("  1,234  42%  1.00MB/s  0:00:01\nPANEL_EXIT:0\n");
        assert_eq!(latest.map(|l| l.0), Some(42));
        assert_eq!(exit, Some(0));
    }
}
