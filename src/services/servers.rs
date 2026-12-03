//! What the panel does on one server. The HTTP handlers and `mcp:serve` both call these with the same validated input,
//! so validation, confinement and the dangerous-command confirmation are one piece of code.

use std::collections::BTreeMap;
use std::path::PathBuf;

use base64::Engine;
use hmac::{Hmac, Mac};
use laravel::task;
use laravel::validation::invalid;
use regex::Regex;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use tokio::sync::mpsc;

use crate::config::panel::{base_path, panel};
use crate::services::ssh::{Source, Ssh, SshResult, quote};
use crate::services::ssh_config::{self, Host};
use crate::services::{notifier, secrets, settings};

/// App types stack.sh deploys (its TYPES); keep in sync with add-app.tsx.
const APP_TYPES: [&str; 10] = [
    "laravel",
    "ci3",
    "ci4",
    "yii",
    "django",
    "fastapi",
    "flask",
    "streamlit",
    "node",
    "bun",
];

const GITHUB_GIT: &str = include_str!("../../scripts/remote/github_git.sh");
const NOTIFY: &str = include_str!("../../scripts/remote/notify.sh");
const RECORD_DEPLOY: &str = include_str!("../../scripts/remote/record_deploy.sh");
const ALERT: &str = include_str!("../../scripts/remote/alert.sh");
const HOOK: &str = include_str!("../../scripts/remote/hook.sh");

const DANGEROUS: [(&str, &str); 16] = [
    (
        r"\brm\s+(-\S*[rRf]|--recursive|--force)",
        "rm rekursif / paksa (hapus file)",
    ),
    (r"\b(mkfs|fdisk|parted|wipefs|sfdisk)\b", "format / partisi disk"),
    (r"\bdd\b.*\bof=", "dd menulis langsung ke file/device"),
    (r">\s*/dev/(sd|nvme|vd|xvd)", "menulis langsung ke disk"),
    (
        r"\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b",
        "mematikan / restart server",
    ),
    (r"\bdocker\s+(compose\s+)?down\b", "menghentikan stack docker"),
    (
        r"\bdocker\s+(volume\s+(rm|prune)|system\s+prune|rm\s+-\S*f|rmi\s+-\S*f)",
        "menghapus container/volume/image docker",
    ),
    (
        r"(?i)\b(drop\s+(database|table|schema)|truncate\s+table)\b",
        "menghapus data database",
    ),
    (
        r"\bgit\s+(reset\s+--hard|clean\s+-\S*f|push\s+.*(-f\b|--force))",
        "git destruktif",
    ),
    (r"\b(chmod|chown)\s+-\S*R", "mengubah izin/pemilik secara rekursif"),
    (r"\b(kill|pkill|killall)\b", "mematikan proses"),
    (r"\bsudo\b|\bsu\s", "menjalankan sebagai root"),
    (r":\(\)\s*\{", "fork bomb"),
    (r"\bcrontab\s+-r\b", "menghapus crontab"),
    (r"\bstack\.sh\s+(down|adopt)\b", "stack.sh down/adopt"),
    (
        r"\bstack\.sh\s+dbmigrate\b",
        "stack.sh dbmigrate (app berhenti sampai deploy)",
    ),
];

// ---- input (also the MCP tools' arguments) ----

#[laravel::input]
#[validate(authenticated)]
pub struct AppName {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub app: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Service {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub service: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Deploy {
    #[validate(regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub app: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct DbMigrate {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub app: String,
    /// Database engines stack.sh runs (DB_ENGINES in stack-kit/lib/db.sh); keep in sync with db-migrate.tsx.
    #[validate(required, one_of("mysql", "pgsql"))]
    pub to: String,
    pub replace: Option<bool>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct GitPull {
    #[validate(required, max_length(255), regex(r"\A[A-Za-z0-9][A-Za-z0-9._-]*\z"))]
    pub folder: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct BackupSchedule {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub app: String,
    pub enabled: Option<bool>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct DeployLog {
    #[validate(required, regex(r"\A[0-9]{9,}-[a-z0-9_-]+\.log\z"))]
    pub log: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Rollback {
    #[validate(required, regex(r"\A[a-z0-9][a-z0-9_-]*\z"))]
    pub app: String,
    #[validate(required, regex(r"\A[0-9a-f]{40}\z"))]
    pub commit: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Exec {
    #[validate(required, max_length(4000))]
    pub command: String,
    pub confirm: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Secret {
    #[validate(required, max_length(1024))]
    pub secret: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct AppsList {
    #[validate(required, max_length(20000))]
    pub content: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct StackShUpload {
    #[validate(required)]
    pub hosts: Vec<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct NewApp {
    /// stack.sh's own rule: the name becomes a container hostname, so no underscores
    #[validate(required, max_length(40), regex(r"\A[a-z0-9][a-z0-9-]*\z"))]
    pub name: String,
    #[validate(max_length(255), regex(r"\A[A-Za-z0-9][A-Za-z0-9._-]*\z"))]
    pub folder: Option<String>,
    #[serde(rename = "type")]
    #[validate(required)]
    pub kind: String,
    #[validate(required, max_length(255), regex(r"\A[a-z0-9.-]+(,[a-z0-9.-]+)*\z"))]
    pub domain: String,
    #[validate(max_length(255), regex(r"\A[A-Za-z0-9_=,./ -]*\z"))]
    pub options: Option<String>,
    #[validate(required, one_of("git", "upload", "existing"))]
    pub source: String,
    #[validate(max_length(500), regex(r#"\A(https://|git@)[^\s'"]+\z"#))]
    pub repo: Option<String>,
    #[validate(max_length(100), regex(r"\A[A-Za-z0-9._/-]+\z"))]
    pub branch: Option<String>,
}

/// An uploaded archive for NewApp: the temp file on this computer and the name the browser gave it.
pub struct Archive {
    pub path: PathBuf,
    pub name: String,
}

// ---- shared pieces ----

pub fn stack_dir(host: &Host) -> String {
    panel().stack_dir(&host.alias, &host.user)
}

/// Sets $D (stack folder) and $S (stack.sh on the server), and makes a typed `stack.sh ...` work: `bash -lc` is not
/// interactive, so the PATH line in ~/.bashrc never applies here. kit_sha = one hash over stack.sh and its lib/*.sh
/// (C locale: the same file order as local_stack_sha()).
pub fn prelude(alias: &str) -> laravel::Result<String> {
    let host = ssh_config::host(alias)?;
    Ok(format!(
        "D={}\nS=$(command -v stack.sh 2>/dev/null || echo \"$HOME/stack-kit/stack.sh\")\nstack.sh() {{ \"$S\" \"$@\"; }}\nN={}\n{NOTIFY}\nkit_sha() {{ (LC_ALL=C; cat \"$S\" \"$(dirname \"$S\")\"/lib/*.sh 2>/dev/null) | sha1sum | cut -d' ' -f1; }}\n",
        quote(&stack_dir(&host)),
        quote(&settings::value("notify_url")),
    ))
}

pub fn strip_ansi(text: &str) -> String {
    Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]")
        .expect("valid regex")
        .replace_all(text, "")
        .into_owned()
}

pub fn output(result: &SshResult) -> Value {
    json!({ "ok": result.successful(), "output": strip_ansi(&result.output) })
}

/// Split "@@name" marked output into name => body.
pub fn sections(output: &str) -> BTreeMap<String, String> {
    let mut sections = BTreeMap::<String, String>::new();
    let mut name: Option<String> = None;
    for line in output.replace('\r', "").split('\n') {
        match line
            .strip_prefix("@@")
            .filter(|n| !n.is_empty() && n.chars().all(|c| c.is_alphanumeric() || c == '_'))
        {
            Some(marker) => {
                sections.insert(marker.into(), String::new());
                name = Some(marker.into());
            }
            None => {
                if let Some(body) = name.as_ref().and_then(|n| sections.get_mut(n)) {
                    body.push_str(line);
                    body.push('\n');
                }
            }
        }
    }
    sections.values_mut().for_each(|body| *body = body.trim().to_owned());
    sections
}

pub fn normalize(content: &str) -> String {
    let mut content = content.replace("\r\n", "\n");
    if !content.ends_with('\n') {
        content.push('\n');
    }
    content
}

pub fn host_props(host: &Host, has_secret: bool) -> Value {
    json!({
        "alias": host.alias,
        "hostname": host.hostname,
        "user": host.user,
        "port": host.port,
        "auth": if host.identity.is_some() { "key" } else { "password" },
        "has_secret": has_secret,
    })
}

pub async fn all_host_props(user: Option<i64>) -> laravel::Result<Vec<Value>> {
    let mut props = Vec::new();
    for host in ssh_config::hosts() {
        let has = secrets::has(user, &host).await?;
        props.push(host_props(&host, has));
    }
    Ok(props)
}

pub fn dangerous_reasons() -> Vec<&'static str> {
    DANGEROUS.iter().map(|(_, reason)| *reason).collect()
}

pub fn danger_reasons(command: &str) -> Vec<&'static str> {
    DANGEROUS
        .iter()
        .filter(|(pattern, _)| Regex::new(pattern).expect("valid regex").is_match(command))
        .map(|(_, reason)| *reason)
        .collect()
}

/// Files of one kit subfolder, sorted by name.
fn kit_files(dir: PathBuf) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    files.sort();
    files
}

fn kit_dir() -> PathBuf {
    panel().stack_sh().parent().map(PathBuf::from).unwrap_or_default()
}

/// Hash of the local kit's code: stack.sh + lib/*.sh as uploaded (the server's side is kit_sha in prelude()).
pub fn local_stack_sha() -> Option<String> {
    let path = panel().stack_sh();
    if !path.is_file() {
        return None;
    }
    let libs = kit_files(kit_dir().join("lib"))
        .into_iter()
        .filter(|p| p.extension().is_some_and(|e| e == "sh"));
    let mut hash = Sha1::new();
    for file in std::iter::once(path).chain(libs) {
        hash.update(normalize(&std::fs::read_to_string(file).ok()?));
    }
    Some(format!("{:x}", hash.finalize()))
}

pub fn stack_readme() -> Option<String> {
    std::fs::read_to_string(kit_dir().join("README.md")).ok()
}

// ---- parsing ----

/// Folder name -> https://github.com/<owner>/<repo>. Only owner/repo leave the server: a remote like
/// https://<token>@github.com/... carries a credential that must not reach the browser.
pub fn github_repos(lines: &str) -> BTreeMap<String, String> {
    let re = Regex::new(r"github\.com[:/]+([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/*$").expect("valid regex");
    lines
        .lines()
        .filter_map(|line| line.trim().split_once('\t'))
        .filter_map(|(folder, url)| {
            let m = re.captures(url)?;
            Some((folder.to_owned(), format!("https://github.com/{}/{}", &m[1], &m[2])))
        })
        .collect()
}

/// Folder -> what was pulled since its last deploy: commit count, `git diff --shortstat`, up to 5 commit subjects.
pub fn pending_deploys(lines: &str) -> BTreeMap<String, Value> {
    lines
        .split('\n')
        .filter_map(|line| {
            let mut parts = line.splitn(4, '\t');
            let folder = parts.next().filter(|f| !f.is_empty())?;
            let commits: i64 = parts.next().unwrap_or("").trim().parse().unwrap_or(0);
            let stat = parts.next().unwrap_or("").trim();
            let subjects: Vec<&str> = parts
                .next()
                .unwrap_or("")
                .split('\x1f')
                .filter(|s| !s.is_empty())
                .collect();
            Some((
                folder.to_owned(),
                json!({ "commits": commits, "stat": stat, "subjects": subjects }),
            ))
        })
        .collect()
}

/// App -> the engines its database moved between (`stack.sh dbmigrate`) while the app still waits for its deploy.
pub fn pending_db_moves(lines: &str) -> BTreeMap<String, Value> {
    lines
        .lines()
        .filter_map(|line| match line.split_whitespace().collect::<Vec<_>>()[..] {
            [app, from, to] => Some((app.to_owned(), json!({ "from": from, "to": to }))),
            _ => None,
        })
        .collect()
}

pub fn parse_apps_list(content: &str) -> Vec<Value> {
    content
        .lines()
        .filter_map(|line| {
            let mut rest = line.split('#').next().unwrap_or("").trim();
            if rest.is_empty() {
                return None;
            }
            let mut word = || {
                let (word, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
                rest = tail.trim_start();
                word
            };
            let (name, kind, domain) = (word(), word(), word());
            Some(json!({ "name": name, "type": kind, "domain": domain, "options": rest }))
        })
        .collect()
}

/// docker compose prints one JSON object per line (v2.21+) or a single array (older).
pub fn parse_containers(text: &str) -> Vec<Value> {
    let rows: Vec<Value> = if text.starts_with('[') {
        serde_json::from_str(text).unwrap_or_default()
    } else {
        text.lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    };
    let field = |row: &Value, name: &str| row[name].as_str().unwrap_or("").to_owned();
    rows.iter()
        .map(|c| json!({ "name": field(c, "Name"), "service": field(c, "Service"), "state": field(c, "State"), "status": field(c, "Status") }))
        .collect()
}

// ---- operations ----

/// Resources, stack.sh version, apps.list and containers in one round trip.
pub async fn overview(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = prelude(host)? + include_str!("../../scripts/remote/overview.sh");
    let s = sections(&ssh.run(host, &script, 30).await?.output);
    let get = |name: &str| s.get(name).map(String::as_str).unwrap_or("");
    let numbers = |name: &str| {
        get(name)
            .split_whitespace()
            .map(|n| n.parse::<u64>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    let load: Vec<f64> = get("load")
        .split_whitespace()
        .map(|n| n.parse().unwrap_or(0.0))
        .collect();
    let (mem, disk) = (numbers("mem"), numbers("disk"));
    let stack_sh = get("stacksh")
        .split_once('\n')
        .map(|(sha, path)| json!({ "sha": sha, "path": path }));
    let stack = s.get("dir").map(|dir| {
        json!({ "dir": dir, "apps_list": get("apps"), "apps": parse_apps_list(get("apps")), "containers": parse_containers(get("ps")) })
    });

    Ok(json!({
        "resources": {
            "uptime": s.get("uptime"),
            "load": load,
            "cpus": get("cpus").parse::<u32>().unwrap_or(0),
            "mem_total": mem.first().copied().unwrap_or(0),
            "mem_available": mem.get(1).copied().unwrap_or(0),
            "disk_total": disk.first().copied().unwrap_or(0),
            "disk_available": disk.get(1).copied().unwrap_or(0),
        },
        "stack_sh": stack_sh,
        "github": github_repos(get("github")),
        "pending": pending_deploys(get("pending")),
        "db_pending": pending_db_moves(get("dbpending")),
        "stack": stack,
    }))
}

/// A script whose output is streamed to the page; a non-zero exit is reported when `fail_label` is set.
pub struct Job {
    pub script: String,
    pub timeout: u64,
    pub fail_label: Option<String>,
}

/// Run a job to the end, even when nobody reads `output` any more.
pub async fn run_job(ssh: Ssh, host: String, job: Job, output: mpsc::Sender<Vec<u8>>) {
    // raw: the panel renders it in xterm.js, so colors (stack.sh info/warn, docker progress) show
    match ssh.exec(&host, &job.script, job.timeout, &output).await {
        Ok(code) => {
            let _ = output.send(format!("\n[selesai, exit {code}]\n").into_bytes()).await;
            if let (Some(label), true) = (job.fail_label, code != 0) {
                notifier::send(&format!("{label} GAGAL di {host} (exit {code})")).await;
            }
        }
        Err(error) => {
            let _ = output.send(format!("\n[gagal] {error}\n").into_bytes()).await;
        }
    }
}

pub fn start_job(ssh: Ssh, host: String, job: Job) -> mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = mpsc::channel(64);
    task::spawn(run_job(ssh, host, job, sender));
    receiver
}

/// `stack.sh dbmigrate <app> <engine>`: the app's database is copied to the other engine (source dumped to backups/
/// first, and left as it is), engine= is written to apps.list, and the app stays stopped until its deploy.
pub fn db_migrate(host: &str, input: &DbMigrate) -> laravel::Result<Job> {
    let replace = if input.replace.unwrap_or(false) {
        " --replace"
    } else {
        ""
    };
    let script = format!(
        "{}cd \"$D\" && \"$S\" dbmigrate {} {}{replace} 2>&1\n",
        prelude(host)?,
        quote(&input.app),
        quote(&input.to)
    );
    Ok(Job {
        script,
        timeout: 3600,
        fail_label: None,
    })
}

/// `stack.sh deploy [app]`.
pub fn deploy(host: &str, input: &Deploy) -> laravel::Result<Job> {
    let app = input.app.as_deref().unwrap_or("");
    let script = format!(
        "{}{RECORD_DEPLOY}\nA={}\n{}",
        prelude(host)?,
        quote(app),
        include_str!("../../scripts/remote/deploy.sh")
    );
    let label = format!("deploy {}", input.app.as_deref().unwrap_or("semua app"));
    Ok(Job {
        script,
        timeout: 1800,
        fail_label: Some(label),
    })
}

/// Roll an app back to a commit from its deploy history, then deploy it.
pub fn rollback(host: &str, input: &Rollback) -> laravel::Result<Job> {
    let script = format!(
        "{}{RECORD_DEPLOY}\nA={} C={}\n{}",
        prelude(host)?,
        quote(&input.app),
        quote(&input.commit),
        include_str!("../../scripts/remote/rollback.sh")
    );
    Ok(Job {
        script,
        timeout: 1800,
        fail_label: Some(format!("rollback {}", input.app)),
    })
}

/// Take an app out of the stack: containers removed, line removed from apps.list, backup cron dropped.
pub fn unrelease(host: &str, input: &AppName) -> laravel::Result<Job> {
    let script = format!(
        "{}A={}\n{}",
        prelude(host)?,
        quote(&input.app),
        include_str!("../../scripts/remote/unrelease.sh")
    );
    Ok(Job {
        script,
        timeout: 900,
        fail_label: Some(format!("unrelease {}", input.app)),
    })
}

/// Free-form command in the stack folder. A dangerous one is refused with the reasons until confirm = host alias.
pub fn exec(host: &str, input: &Exec) -> laravel::Result<Result<Job, Vec<&'static str>>> {
    let reasons = danger_reasons(&input.command);
    if !reasons.is_empty() && input.confirm.as_deref() != Some(host) {
        return Ok(Err(reasons));
    }
    let script = format!("{}cd \"$D\" 2>/dev/null || cd ~\n{}\n", prelude(host)?, input.command);
    Ok(Ok(Job {
        script,
        timeout: 600,
        fail_label: None,
    }))
}

/// `git pull --ff-only` in one folder of the stack folder.
pub async fn git_pull(ssh: &Ssh, host: &str, input: &GitPull) -> laravel::Result<Value> {
    let script = format!(
        "{}F={}\n{GITHUB_GIT}\n{}",
        prelude(host)?,
        quote(&input.folder),
        include_str!("../../scripts/remote/git_pull.sh")
    );
    Ok(output(&ssh.run(host, &script, 180).await?))
}

/// `stack.sh backup <app>`: the app's database to backups/<time>/<db>.sql.gz in the stack folder.
pub async fn backup(ssh: &Ssh, host: &str, input: &AppName) -> laravel::Result<Value> {
    let script = format!(
        "{}cd \"$D\" && \"$S\" backup {} 2>&1",
        prelude(host)?,
        quote(&input.app)
    );
    Ok(output(&ssh.run(host, &script, 600).await?))
}

/// Daily database backup of one app (cron of the ssh user). Without `enabled` it only reports. {on: bool}
pub async fn backup_schedule(ssh: &Ssh, host: &str, input: &BackupSchedule) -> laravel::Result<Value> {
    let on = match input.enabled {
        Some(true) => "1",
        Some(false) => "0",
        None => "",
    };
    let script = format!(
        "{}A={} ON={on} R={}\n{}",
        prelude(host)?,
        quote(&input.app),
        quote(&settings::value("backup_rclone")),
        include_str!("../../scripts/remote/backup_schedule.sh")
    );
    let out = ssh.run(host, &script, 30).await?;
    let last = out.output.trim().lines().last().unwrap_or("").trim();
    if !out.successful() || !matches!(last, "ON" | "OFF") {
        return Err(laravel::abort_with(502, out.output.trim().to_owned()));
    }
    Ok(json!({ "on": last == "ON" }))
}

/// One health sample (scripts/health.sh): the dashboard's fallback for hosts the terminal-server cannot reach.
pub async fn health(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = format!(
        "set -- 1 1\n{}",
        tokio::fs::read_to_string(base_path("scripts/health.sh")).await?
    );
    let out = ssh.run(host, &script, 30).await?;
    let mut data = serde_json::Map::new();
    for line in out.output.lines() {
        // anything else is a login banner
        if let Ok(Value::Object(object)) = serde_json::from_str(line.trim()) {
            for (key, value) in object {
                data.entry(key).or_insert(value);
            }
        }
    }
    if !data.contains_key("sample") {
        let said = out.output.trim();
        let message = if said.is_empty() { "tidak ada data" } else { said };
        return Err(laravel::abort_with(502, message.to_owned()));
    }
    Ok(Value::Object(data))
}

/// `stack.sh test`: HTTP status of every app through the stack's nginx.
pub async fn test(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = format!("{}cd \"$D\" && \"$S\" test 2>&1", prelude(host)?);
    Ok(output(&ssh.run(host, &script, 60).await?))
}

pub async fn logs(ssh: &Ssh, host: &str, input: &Service) -> laravel::Result<Value> {
    let script = format!(
        "{}cd \"$D\" && docker compose logs --tail=200 --no-color -- {} 2>&1",
        prelude(host)?,
        quote(&input.service)
    );
    Ok(output(&ssh.run(host, &script, 60).await?))
}

/// Output of one past deploy (file in .panel/logs), the last 200 KB.
pub async fn deploy_log(ssh: &Ssh, host: &str, input: &DeployLog) -> laravel::Result<Value> {
    let script = format!(
        "{}L={}\ncd \"$D\" && tail -c 200000 \".panel/logs/$L\" 2>&1 || echo \"log tidak ada (dihapus setelah 30 hari)\"",
        prelude(host)?,
        quote(&input.log)
    );
    Ok(output(&ssh.run(host, &script, 30).await?))
}

/// Deploy history of one app (newest first): [{time, commit, log, subject}].
pub async fn history(ssh: &Ssh, host: &str, input: &AppName) -> laravel::Result<Value> {
    let script = format!(
        "{}A={}\n{}",
        prelude(host)?,
        quote(&input.app),
        include_str!("../../scripts/remote/history.sh")
    );
    Ok(Value::Array(parse_history(&ssh.run(host, &script, 30).await?.output)))
}

pub fn parse_history(text: &str) -> Vec<Value> {
    let re = Regex::new(r"^([0-9]{9,}) ([0-9a-f]{40}) (\S+) ?(.*)$").expect("valid regex");
    text.lines()
        .filter_map(|line| re.captures(line.trim()))
        .map(|m| {
            let log = Some(&m[3]).filter(|log| *log != "-");
            json!({ "time": m[1].parse::<i64>().unwrap_or(0), "commit": &m[2], "log": log, "subject": &m[4] })
        })
        .collect()
}

/// Folders in the stack folder not yet in apps.list, typed like stack.sh's detect_type.
pub async fn app_candidates(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = prelude(host)? + include_str!("../../scripts/remote/app_candidates.sh");
    let s = sections(&ssh.run(host, &script, 60).await?.output);
    let apps: Vec<Value> = s
        .get("apps")
        .map(String::as_str)
        .unwrap_or("")
        .lines()
        .filter(|row| !row.is_empty())
        .map(|row| {
            let mut f = row.split('\t');
            let mut next = || f.next().unwrap_or("");
            let (name, kind, version, statics) = (next(), next(), next(), next());
            let statics: Vec<&str> = statics.split(',').filter(|s| !s.is_empty()).collect();
            json!({ "name": name, "type": kind, "version": version, "static": statics })
        })
        .collect();
    Ok(json!({ "suffix": s.get("suffix").cloned().unwrap_or_default(), "apps": apps }))
}

/// Add an app to the stack: git clone, an uploaded archive, or a folder already there (renamed to `name` when its own
/// name breaks stack.sh's rule); then a line in apps.list.
pub async fn store_app(ssh: &Ssh, host: &str, input: &NewApp, archive: Option<Archive>) -> laravel::Result<Value> {
    if input.kind != "auto" && !APP_TYPES.contains(&input.kind.as_str()) {
        invalid!("type" => "The selected type is invalid.");
    }
    let existing = input.source == "existing";
    let folder_name = input.folder.clone().unwrap_or_default();
    if existing && folder_name.is_empty() {
        invalid!(folder => "The folder field is required.");
    }
    if input.source == "git" && input.repo.is_none() {
        invalid!(repo => "The repo field is required.");
    }
    let lower = archive.as_ref().map(|a| a.name.to_lowercase()).unwrap_or_default();
    let zip = lower.ends_with(".zip");
    if input.source == "upload" && !(zip || lower.ends_with(".gz") || lower.ends_with(".tgz")) {
        invalid!(archive => "The archive must be a .zip, .tar.gz or .tgz file.");
    }

    let dir = stack_dir(&ssh_config::host(host)?);
    let name = quote(&input.name);
    let line = format!(
        "{:<16} {:<8} {} {}",
        input.name,
        input.kind,
        input.domain,
        input.options.as_deref().unwrap_or("")
    );
    let line = quote(line.trim());
    let folder = quote(&folder_name);
    let rename = existing && folder_name != input.name;

    let mut guard = format!("cd {} || exit 1\n", quote(&dir));
    if existing {
        guard += &format!("if [ ! -d {folder} ]; then echo \"folder {folder_name} tidak ada di $(pwd)\"; exit 1; fi\n");
    }
    if !existing || rename {
        guard += &format!(
            "if [ -e {name} ]; then echo \"folder {} sudah ada di $(pwd)\"; exit 1; fi\n",
            input.name
        );
    }
    let also = if existing {
        format!("|{}", folder_name.replace('.', r"\."))
    } else {
        String::new()
    };
    guard += &format!(
        "if grep -qE '^({}{also})[[:space:]]' apps.list 2>/dev/null; then echo \"sudah ada di apps.list\"; exit 1; fi\n",
        input.name
    );

    let fetch = match input.source.as_str() {
        "existing" if rename => format!(
            "mv -n -- {folder} {name} && echo \"folder di-rename: {folder_name} -> {}\" || exit 1\n",
            input.name
        ),
        "existing" => String::new(),
        "git" => {
            let repo = quote(input.repo.as_deref().unwrap_or(""));
            let branch = input
                .branch
                .as_deref()
                .map(|b| format!("--branch {} ", quote(b)))
                .unwrap_or_default();
            // https://github.com/... of a private repo has no credentials on the server: retry over SSH with the
            // server's key, for this command only
            format!(
                "{GITHUB_GIT}\nclone() {{ git \"$@\" clone --depth 1 {branch}-- {repo} {name} 2>&1; }}\nclone || {{ case {repo} in https://github.com/*) echo; echo 'HTTPS gagal -> coba lewat SSH (git@github.com) dengan key server'; clone -c 'url.git@github.com:.insteadOf=https://github.com/';; *) false;; esac; }} || {{ echo; echo 'clone GAGAL, tidak ada yang berubah.'; case {repo} in *github.com*) github_hint;; esac; exit 1; }}\n"
            )
        }
        _ => {
            let Some(file) = archive else {
                invalid!(archive => "The archive field is required.");
            };
            let suffix = if zip { ".zip" } else { ".tar.gz" };
            let remote = format!("{dir}/.panel-upload-{}{suffix}", laravel::str::random(12));
            // Refuse to write before the folder/apps.list checks pass.
            let check = ssh.run(host, &format!("{guard}echo ok"), 30).await?;
            if check.output.trim() != "ok" {
                return Ok(output(&check));
            }
            ssh.put(host, &remote, Source::Files(vec![file.path])).await?;
            let a = quote(&remote);
            [
                format!("mkdir {name}\n"),
                format!("case {a} in\n"),
                format!("  *.zip) unzip -q {a} -d {name} 2>/dev/null || python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' {a} {name} || {{ rm -f {a}; rmdir {name}; exit 1; }} ;;\n"),
                format!("  *) tar xzf {a} -C {name} || {{ rm -f {a}; exit 1; }} ;;\n"),
                "esac\n".to_owned(),
                format!("rm -f {a}\n"),
                // a zipped folder has one top-level folder inside: lift its contents up
                format!("only=$(ls -A {name})\n"),
                format!("if [ \"$(ls -A {name} | wc -l)\" = 1 ] && [ -d {name}/\"$only\" ]; then\n"),
                format!("  mv {name}/\"$only\" {name}/.panel-inner && find {name}/.panel-inner -mindepth 1 -maxdepth 1 -exec mv -t {name} {{}} + && rmdir {name}/.panel-inner\n"),
                "fi\n".to_owned(),
                format!("echo \"diekstrak: $(find {name} -type f | wc -l) file\"\n"),
            ]
            .concat()
        }
    };

    let script = format!(
        "{guard}{fetch}[ -z \"$(tail -c1 apps.list 2>/dev/null)\" ] || echo >> apps.list\necho {line} >> apps.list\necho \"ditambahkan ke apps.list: \"{line}\n"
    );
    Ok(output(&ssh.run(host, &script, 600).await?))
}

/// Overwrites apps.list (previous kept as apps.list.bak).
pub async fn update_apps_list(ssh: &Ssh, host: &str, input: &AppsList) -> laravel::Result<Value> {
    let dir = stack_dir(&ssh_config::host(host)?);
    ssh.put(
        host,
        &format!("{dir}/apps.list.tmp"),
        Source::Bytes(normalize(&input.content).as_bytes()),
    )
    .await?;
    let script = format!(
        "cd {} && cp -f apps.list apps.list.bak && mv -f apps.list.tmp apps.list && echo \"apps.list disimpan\"",
        quote(&dir)
    );
    Ok(output(&ssh.run(host, &script, 30).await?))
}

/// Copies the local stack.sh to every selected host (previous version kept as stack.sh.bak).
pub async fn upload_stack_sh(ssh: &Ssh, input: &StackShUpload) -> laravel::Result<Value> {
    let path = panel().stack_sh();
    let Ok(content) = std::fs::read_to_string(&path) else {
        return Err(laravel::abort_with(
            422,
            format!("stack.sh lokal tidak ditemukan: {}", path.display()),
        ));
    };
    let content = normalize(&content);
    let local = local_stack_sha().unwrap_or_default();

    let mut results = Vec::new();
    for alias in &input.hosts {
        results.push(match upload_to(ssh, alias, &content).await {
            Ok((target, sha, extras)) => {
                let ok = sha == local;
                let mut message = if ok { target } else { format!("hash beda: {sha}") };
                if extras > 0 {
                    message += &format!(" (+{extras} file kit)");
                }
                json!({ "host": alias, "ok": ok, "message": message })
            }
            Err(error) => json!({ "host": alias, "ok": false, "message": error.to_string() }),
        });
    }
    Ok(json!({ "results": results }))
}

async fn upload_to(ssh: &Ssh, alias: &str, content: &str) -> laravel::Result<(String, String, usize)> {
    let script = format!("{}mkdir -p \"$(dirname \"$S\")\" && echo \"$S\"", prelude(alias)?);
    let target = ssh.run(alias, &script, 30).await?.output.trim().to_owned();
    let remote_dir = target.rsplit_once('/').map(|(dir, _)| dir).unwrap_or(".").to_owned();
    // lib/ and templates/ first: the new stack.sh never runs without the modules it sources
    let extras = upload_kit_files(ssh, alias, &remote_dir).await?;
    ssh.put(alias, &format!("{target}.tmp"), Source::Bytes(content.as_bytes()))
        .await?;
    let script = format!(
        "{}S={}\n[ ! -f \"$S\" ] || cp -f \"$S\" \"$S.bak\"; chmod +x \"$S.tmp\" && mv -f \"$S.tmp\" \"$S\" && kit_sha",
        prelude(alias)?,
        quote(&target)
    );
    let sha = ssh.run(alias, &script, 30).await?.output.trim().to_owned();
    Ok((target, sha, extras))
}

/// README.md, lib/* and templates/* next to stack.sh, all in one login.
async fn upload_kit_files(ssh: &Ssh, alias: &str, remote_dir: &str) -> laravel::Result<usize> {
    let local = kit_dir();
    let readme = Some(local.join("README.md")).filter(|p| p.is_file());
    let files: Vec<PathBuf> = readme
        .into_iter()
        .chain(kit_files(local.join("lib")))
        .chain(kit_files(local.join("templates")))
        .collect();
    if files.is_empty() {
        return Ok(0);
    }
    let mut script = format!(
        "set -e\nmkdir -p {} {}\n",
        quote(&format!("{remote_dir}/templates")),
        quote(&format!("{remote_dir}/lib"))
    );
    for file in &files {
        let relative = file.strip_prefix(&local)?.to_string_lossy().replace('\\', "/");
        let bytes = normalize(&std::fs::read_to_string(file)?);
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        let target = quote(&format!("{remote_dir}/{relative}"));
        script += &format!("base64 -d > {target} <<'PANEL_EOF'\n{encoded}\nPANEL_EOF\n");
    }
    ssh.feed(alias, "bash -s", Source::Bytes(script.as_bytes())).await?;
    Ok(files.len())
}

/// Health of stack.sh on the server: where it is, same as local, executable, CRLF, syntax, on PATH.
pub async fn stack_sh_status(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = prelude(host)? + include_str!("../../scripts/remote/stack_sh_status.sh");
    let s = sections(&ssh.run(host, &script, 30).await?.output);
    let get = |name: &str| s.get(name).map(String::as_str).unwrap_or("");
    Ok(json!({
        "path": s.get("path"),
        "exists": get("exists") == "yes",
        "executable": get("executable") == "yes",
        "crlf_lines": get("crlf").parse::<u64>().unwrap_or(0),
        "syntax": get("syntax"),
        "in_path": get("inpath") == "yes",
        "sha": s.get("sha"),
        "templates": get("templates").parse::<u64>().unwrap_or(0),
        "local_sha": local_stack_sha(),
        "local_templates": kit_files(kit_dir().join("templates")).len(),
    }))
}

/// Fix what usually breaks stack.sh after a copy from Windows: CRLF, lost +x, missing from PATH.
pub async fn repair_stack_sh(ssh: &Ssh, host: &str) -> laravel::Result<Value> {
    let script = prelude(host)? + include_str!("../../scripts/remote/stack_sh_repair.sh");
    Ok(output(&ssh.run(host, &script, 30).await?))
}

// ---- GitHub webhook ----

fn hmac_hex(key: &str, data: &[u8]) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts keys of any length");
    mac.update(data);
    format!("{:x}", mac.finalize().into_bytes())
}

/// Per host+app, derived from APP_KEY (nothing to store); GitHub signs each delivery with it.
pub fn webhook_secret(host: &str, app: &str) -> String {
    let key = laravel::config().app.key.clone().unwrap_or_default();
    hmac_hex(&key, format!("webhook/{host}/{app}").as_bytes())
}

/// "sha256=<hex>" over the raw body, compared in constant time.
pub fn signed(host: &str, app: &str, body: &[u8], header: Option<&str>) -> bool {
    let expected = format!("sha256={}", hmac_hex(&webhook_secret(host, app), body));
    let given = header.unwrap_or("").as_bytes();
    given.len() == expected.len() && expected.bytes().zip(given).fold(0, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// GitHub push -> pull + deploy that app, detached on the server (GitHub gives up after 10 s).
pub async fn start_hook(host: &str, app: &str, branch: &str, failed_url: &str) -> laravel::Result<SshResult> {
    let script = format!(
        "{}A={} B={} P={} K={}\ncd \"$D\" && grep -qE \"^$A[[:space:]]\" apps.list || {{ echo 'app tidak ada di apps.list'; exit 3; }}\nmkdir -p .panel/hooks .panel/logs && L=\"$(date +%s)-$A.log\" && cat > \".panel/hooks/$A.sh\" <<'HOOK_EOF'\n{GITHUB_GIT}\n{RECORD_DEPLOY}\n{NOTIFY}\n{ALERT}\n{HOOK}\nHOOK_EOF\nnohup flock -n \".panel/hooks/$A.lock\" bash \".panel/hooks/$A.sh\" \"$D\" \"$S\" \"$A\" \"$B\" \"$N\" \"$P\" \"$K\" \"$L\" >\".panel/logs/$L\" 2>&1 </dev/null &\necho started",
        prelude(host)?,
        quote(app),
        quote(branch),
        quote(failed_url),
        quote(&webhook_secret(host, app)),
    );
    Ssh { user: None }.run(host, &script, 30).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_output_is_parsed() {
        let s = sections("banner\n@@a\n1\n2\r\n@@b\n\n@@c\nx\n");
        assert_eq!((s["a"].as_str(), s["b"].as_str(), s["c"].as_str()), ("1\n2", "", "x"));
        assert_eq!(
            github_repos("blog\thttps://token@github.com/o/r.git\nx\tgit@gitlab.com:o/r")
                .into_iter()
                .collect::<Vec<_>>(),
            [("blog".to_owned(), "https://github.com/o/r".to_owned())]
        );
        assert_eq!(
            parse_apps_list("# c\nblog  laravel a.id seed=1 x=2\n")[0]["options"],
            "seed=1 x=2"
        );
        assert_eq!(
            parse_containers(r#"[{"Name":"n","State":"running"}]"#)[0]["state"],
            "running"
        );
        let history = parse_history(&format!("motd\n1700000000 {} - fix it\n", "a".repeat(40)));
        assert_eq!(
            (history.len(), &history[0]["log"], &history[0]["subject"]),
            (1, &Value::Null, &json!("fix it"))
        );
    }

    #[test]
    fn dangerous_commands_are_recognised() {
        for command in [
            "rm -rf x",
            "sudo ls",
            "docker compose down",
            "DROP TABLE users",
            "stack.sh down",
        ] {
            assert!(!danger_reasons(command).is_empty(), "{command}");
        }
        assert!(danger_reasons("ls -la && git pull && docker compose ps").is_empty());
    }
}
