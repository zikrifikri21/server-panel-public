//! The file card and the code editor of a server: list, read, save, create / rename / delete / extract, move, upload,
//! download. Every path is confined to the stack folder on the server (see scope()).

use std::path::PathBuf;

use laravel::validation::invalid;
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use tokio::process::Child;

use crate::services::servers::{output, sections, stack_dir};
use crate::services::ssh::{Source, Ssh, quote};
use crate::services::ssh_config;

// ---- input ----

#[laravel::query]
#[derive(Serialize)]
pub struct Download {
    #[validate(
        required,
        min_items(1),
        max_items(300),
        each(max_length(1024), regex(r"\A/[^\x00\n]*\z"))
    )]
    pub paths: Vec<String>,
    #[default]
    pub inline: u8,
}

#[laravel::query]
#[derive(Serialize)]
pub struct FilePath {
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"))]
    pub path: String,
}

#[laravel::query]
#[derive(Serialize)]
pub struct TreePath {
    #[validate(max_length(1024), regex(r"\A/[^\x00]*\z"))]
    pub path: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct WriteFile {
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"))]
    pub path: String,
    #[validate(max_length(2097152))]
    pub content: Option<String>,
    #[validate(required, regex(r"\A[0-9a-f]{40}\z"))]
    pub sha: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct FileOp {
    #[validate(required, one_of("file", "folder", "rename", "delete", "extract", "chmod", "chown"))]
    pub action: String,
    pub recursive: Option<bool>,
    #[validate(
        required,
        min_items(1),
        max_items(500),
        each(max_length(1024), regex(r"\A/[^\x00]*\z"))
    )]
    pub paths: Vec<String>,
    #[validate(max_length(255), regex(r"\A[^/\x00]+\z"), not_one_of(".", ".."))]
    pub name: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct Move {
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"))]
    pub from: String,
    #[validate(required, max_length(1024), regex(r"\A/[^\x00]*\z"))]
    pub to: String,
}

// ---- shared ----

/// Bash setting R = the folder file actions are confined to: the stack folder, or the whole server for a host that logs
/// in as root (R empty, so the `"$R"/?*` checks still refuse "/" itself).
pub fn scope(alias: &str) -> laravel::Result<String> {
    let host = ssh_config::host(alias)?;
    Ok(if host.user == "root" {
        "R=\n".to_owned()
    } else {
        // a stack folder the user cannot enter (or that does not exist) falls back to their home
        format!(
            "R=$(realpath -m {})\n{{ [ -d \"$R\" ] && [ -r \"$R\" ] && [ -x \"$R\" ]; }} || R=$(realpath -m \"$HOME\")\n",
            quote(&stack_dir(&host))
        )
    })
}

fn set_args<I: IntoIterator<Item = S>, S: AsRef<str>>(args: I) -> String {
    let quoted: Vec<String> = args.into_iter().map(|a| quote(a.as_ref())).collect();
    format!("set -- {}\n", quoted.join(" "))
}

fn parent(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((dir, _)) => dir,
        None => ".",
    }
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha1::digest(bytes))
}

// ---- download ----

/// A running command on the server whose stdout is the response body.
pub struct Downloading {
    pub child: Child,
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
}

fn disposition(kind: &str, name: &str) -> String {
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && !matches!(c, '"' | '\\' | '%') || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded: String = name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

/// What the editor's viewer can show inline; anything else is a plain download.
fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/vnd.microsoft.icon",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// "bytes=a-b" / "bytes=a-" / "bytes=-n" against a file of `size` bytes: (first, last). Err = unsatisfiable.
pub fn range(header: Option<&str>, size: i64) -> Option<Result<(i64, i64), ()>> {
    let m = Regex::new(r"^bytes=(\d*)-(\d*)$")
        .expect("valid regex")
        .captures(header?)?;
    let (from, to) = match (m[1].parse::<i64>().ok(), m[2].parse::<i64>().ok()) {
        (None, Some(suffix)) => (size - suffix, size - 1),
        (Some(from), to) => (from, to.map_or(size - 1, |to| to.min(size - 1))),
        (None, None) => return None,
    };
    Some(if from < 0 || from > to { Err(()) } else { Ok((from, to)) })
}

/// One file as is; a folder, or several items, as one .tar.gz made on the server. Streamed, so size is no limit. Paths
/// inside the archive are relative to the items' common parent (same-named files in different folders stay apart).
pub async fn download(
    ssh: &Ssh,
    host: &str,
    input: &Download,
    range_header: Option<&str>,
) -> laravel::Result<Downloading> {
    // ponytail: paths go in the query string (a plain link downloads), so a few hundred items at most
    let script = scope(host)? + &set_args(&input.paths) + include_str!("../../scripts/remote/download_check.sh");
    let out = ssh.run(host, &script, 30).await?;
    // the last lines: a login shell may print a banner first
    let all: Vec<&str> = out.output.trim().split('\n').collect();
    let lines = &all[all.len().saturating_sub(input.paths.len())..];
    let last = lines.last().copied().unwrap_or("");
    if let Some(path) = last.strip_prefix("missing ") {
        return Err(laravel::abort_with(404, format!("Tidak ada: {path}")));
    }
    if let Some(path) = last.strip_prefix("outside ") {
        return Err(laravel::abort_with(403, format!("Di luar folder stack: {path}")));
    }
    if let Some(path) = last.strip_prefix("notfile ") {
        return Err(laravel::abort_with(
            422,
            format!("Bukan file atau folder biasa: {path}"),
        ));
    }
    let re = Regex::new(r"^(file|dir) (\d+|-) (/.+)$").expect("valid regex");
    let mut items: Vec<(String, bool, i64)> = Vec::new();
    for line in lines {
        let Some(m) = re.captures(line.trim()).filter(|_| out.successful()) else {
            return Err(laravel::abort_with(500, out.output.trim().to_owned()));
        };
        if !items.iter().any(|(path, ..)| path == &m[3]) {
            items.push((m[3].to_owned(), &m[1] == "file", m[2].parse().unwrap_or(0)));
        }
    }
    // an item inside another selected folder is in the archive already
    let reals: Vec<String> = items.iter().map(|(p, ..)| p.clone()).collect();
    items.retain(|(p, ..)| !reals.iter().any(|q| p.starts_with(&format!("{q}/"))));

    if let [(file, true, size)] = &items[..] {
        // ?inline=1: the editor's image / video / audio viewer, any size. Range lets a video seek.
        let size = *size;
        let inline = input.inline == 1;
        let name = basename(file);
        let mut headers = vec![
            (
                "Content-Type",
                if inline { mime(name) } else { "application/octet-stream" }.to_owned(),
            ),
            (
                "Content-Disposition",
                disposition(if inline { "inline" } else { "attachment" }, name),
            ),
            ("Accept-Ranges", "bytes".to_owned()),
            // a file from the server is never a page of this panel
            (
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; sandbox".to_owned(),
            ),
            ("X-Content-Type-Options", "nosniff".to_owned()),
        ];
        let (mut from, mut to, mut status) = (0, size - 1, 200);
        if let Some(wanted) = range(range_header, size) {
            (from, to) = wanted.map_err(|()| laravel::abort_with(416, "Range tidak bisa dipenuhi"))?;
            status = 206;
            headers.push(("Content-Range", format!("bytes {from}-{to}/{size}")));
        }
        let length = (to - from + 1).max(0);
        headers.push(("Content-Length", length.to_string()));
        let command = if status == 200 {
            format!("cat -- {}", quote(file))
        } else {
            format!("tail -c +{} -- {} | head -c {length}", from + 1, quote(file))
        };
        return Ok(Downloading {
            child: ssh.pipe(host, &command).await?,
            status,
            headers,
        });
    }

    let paths: Vec<&str> = items.iter().map(|(p, ..)| p.as_str()).collect();
    let mut common = parent(paths[0]);
    for path in &paths {
        while common != "/" && !path.starts_with(&format!("{common}/")) {
            common = parent(common);
        }
    }
    // "./name": a name starting with "-" is not taken for a tar option
    let skip = common.trim_end_matches('/').len() + 1;
    let names: Vec<String> = paths.iter().map(|p| quote(&format!("./{}", &p[skip..]))).collect();
    let name = match paths[..] {
        [only] => basename(only).to_owned(),
        _ => format!(
            "{}-{}-item",
            Some(basename(common)).filter(|n| !n.is_empty()).unwrap_or("server"),
            paths.len()
        ),
    };
    // stderr off: warnings must not mix into the archive bytes
    let command = format!("tar -czf - -C {} {} 2>/dev/null", quote(common), names.join(" "));
    Ok(Downloading {
        child: ssh.pipe(host, &command).await?,
        status: 200,
        headers: vec![
            ("Content-Type", "application/gzip".to_owned()),
            (
                "Content-Disposition",
                disposition("attachment", &format!("{name}.tar.gz")),
            ),
            ("X-Accel-Buffering", "no".to_owned()),
        ],
    })
}

// ---- editor ----

/// Real path of an existing regular file inside the stack folder (symlinks resolved on the server), or 403/404.
async fn editable_path(ssh: &Ssh, host: &str, path: &str) -> laravel::Result<String> {
    let script = format!(
        "{}F=$(realpath -e -- {} 2>/dev/null) || {{ echo missing; exit 1; }}\n{}",
        scope(host)?,
        quote(path),
        include_str!("../../scripts/remote/editable_path.sh")
    );
    let out = ssh.run(host, &script, 30).await?;
    let line = out.output.trim();
    let refuse = |status, message: String| Err(laravel::abort_with(status, message));
    match line {
        "missing" => refuse(404, format!("Tidak ada: {path}")),
        "outside" => refuse(403, "Di luar folder stack — pakai Terminal (host root bebas)".into()),
        "notfile" => refuse(422, "Bukan file biasa".into()),
        "toobig" => refuse(422, "File lebih dari 2 MB, edit lewat Terminal".into()),
        _ if out.successful() && line.starts_with('/') => Ok(line.to_owned()),
        _ => refuse(500, line.to_owned()),
    }
}

/// A file for the code editor: text only, up to 2 MB, inside the stack folder. `sha` guards the later save.
pub async fn read(ssh: &Ssh, host: &str, input: &FilePath) -> laravel::Result<Value> {
    let path = editable_path(ssh, host, &input.path).await?;
    let content = ssh.get(host, &path).await?;
    if content.iter().take(8000).any(|b| *b == 0) {
        return Err(laravel::abort_with(422, "File biner, tidak bisa diedit di sini"));
    }
    let hash = sha(&content);
    // editing a non-UTF-8 file (e.g. latin1) in the browser would corrupt it on save
    let content =
        String::from_utf8(content).map_err(|_| laravel::abort_with(422, "File bukan UTF-8, edit lewat Terminal"))?;
    Ok(json!({ "path": path, "content": content, "sha": hash }))
}

/// Save from the code editor. None when the file changed since it was opened (409). Written to a temp file next to it
/// and renamed over, so a dropped connection never leaves half a file; permissions are kept. No .bak next to it: a
/// stray config.php.bak in a static folder would be served as plain text.
pub async fn write(ssh: &Ssh, host: &str, input: &WriteFile) -> laravel::Result<Option<Value>> {
    let path = editable_path(ssh, host, &input.path).await?;
    if sha(&ssh.get(host, &path).await?) != input.sha {
        return Ok(None);
    }
    let content = input.content.as_deref().unwrap_or("");
    let tmp = format!("{path}.panel-{}", laravel::str::random(8));
    ssh.put(host, &tmp, Source::Bytes(content.as_bytes())).await?;
    let (q, t) = (quote(&path), quote(&tmp));
    let script = format!("chmod --reference={q} {t} && mv -f {t} {q} || {{ rm -f {t}; exit 1; }}");
    let result = ssh.run(host, &script, 30).await?;
    if !result.successful() {
        return Err(laravel::abort_with(500, format!("Gagal menyimpan: {}", result.output)));
    }
    Ok(Some(json!({ "ok": true, "sha": sha(content.as_bytes()) })))
}

// ---- file card ----

/// file / folder = create `name` in paths[0]; rename paths[0] to `name`; delete / chmod / chown every path; extract the
/// archive paths[0] into a folder named after it.
pub async fn op(ssh: &Ssh, host: &str, input: &FileOp) -> laravel::Result<Value> {
    let action = input.action.as_str();
    let name = input.name.as_deref().unwrap_or("");
    if matches!(action, "file" | "folder" | "rename" | "chmod" | "chown") && name.is_empty() {
        invalid!(name => "The name field is required.");
    }
    // chmod: 644 / 0755; chown: user or user:group (names only, never options or numeric tricks)
    let format = match action {
        "chmod" => Some(r"^[0-7]{3,4}$"),
        "chown" => Some(r"(?i)^[a-z_][a-z0-9_.-]*\$?(:[a-z_][a-z0-9_.-]*\$?)?$"),
        _ => None,
    };
    if format.is_some_and(|re| !Regex::new(re).expect("valid regex").is_match(name)) {
        invalid!(name => "Format tidak valid");
    }
    let count = if matches!(action, "delete" | "chmod" | "chown") {
        input.paths.len()
    } else {
        1
    };
    let script = format!(
        "{}A={}\nN={}\nREC={}\n{}{}",
        scope(host)?,
        quote(action),
        quote(name),
        if input.recursive.unwrap_or(false) { "-R" } else { "" },
        set_args(&input.paths[..count]),
        include_str!("../../scripts/remote/file_op.sh")
    );
    Ok(output(&ssh.run(host, &script, 600).await?))
}

/// Move a file/folder into another folder; both must stay inside the stack folder (checked on the server).
pub async fn move_item(ssh: &Ssh, host: &str, input: &Move) -> laravel::Result<Value> {
    // the item itself is not resolved (a symlink moves as a link), its parent and the target are
    let script = format!(
        "{}from={}\nF=\"$(realpath -m \"$(dirname \"$from\")\")/$(basename \"$from\")\"; T=$(realpath -m {})\n{}",
        scope(host)?,
        quote(&input.from),
        quote(&input.to),
        include_str!("../../scripts/remote/move.sh")
    );
    Ok(output(&ssh.run(host, &script, 30).await?))
}

/// Files from the computer into a folder inside the stack folder; `paths` are relative to it ("a.txt",
/// "folder/sub/b.png"), so a dropped folder keeps its layout. Without `files` it only checks the paths (the browser sends
/// the whole set first, then the files in batches). Never overwrites: each file goes to a temp name next to its target
/// and is renamed only when the name is still free.
pub async fn upload(ssh: &Ssh, host: &str, dir: &str, paths: &[String], files: &[PathBuf]) -> laravel::Result<Value> {
    let valid_dir = dir.starts_with('/') && dir.len() <= 1024 && !dir.contains(['\0', '\n']);
    if !valid_dir {
        invalid!(dir => "The dir field is invalid.");
    }
    if paths.is_empty() || paths.len() > 500 {
        invalid!(paths => "The paths field must have 1 to 500 items.");
    }
    for path in paths {
        let bad = path.len() > 1024
            || path.contains(['\0', '\n', '\\'])
            || path.split('/').any(|seg| matches!(seg, "" | "." | ".."));
        if bad {
            return Err(laravel::abort_with(422, format!("Nama tidak valid: {path}")));
        }
    }
    let mut unique = paths.to_vec();
    unique.sort();
    unique.dedup();
    if unique.len() < paths.len() {
        return Err(laravel::abort_with(422, "Ada dua file dengan path sama"));
    }
    if !files.is_empty() && files.len() != paths.len() {
        return Err(laravel::abort_with(422, "Jumlah file dan path tidak sama"));
    }

    // every target: free, and (after symlinks in its existing folders) still inside the stack folder
    let script = format!(
        "{}{}D=$(realpath -e -- {d} 2>/dev/null) && [ -d \"$D\" ] || {{ echo \"bukan folder: \"{d}; exit 1; }}\n{}",
        scope(host)?,
        set_args(paths),
        include_str!("../../scripts/remote/upload_check.sh"),
        d = quote(dir),
    );
    let check = ssh.run(host, &script, 30).await?;
    let last = check.output.trim().lines().last().unwrap_or("").trim();
    let Some(dir) = last
        .strip_prefix("ok ")
        .filter(|_| check.successful() && !files.is_empty())
    else {
        return Ok(output(&check));
    };

    // one login for all files: their bytes follow each other on stdin and `head -c` cuts them apart again
    let mut write = String::from("set -e\n");
    let mut folders: Vec<String> = paths
        .iter()
        .filter(|p| p.contains('/'))
        .map(|p| format!("{dir}/{}", parent(p)))
        .collect();
    folders.sort();
    folders.dedup();
    if !folders.is_empty() {
        let quoted: Vec<String> = folders.iter().map(|f| quote(f)).collect();
        write += &format!("mkdir -p -- {}\n", quoted.join(" "));
    }
    let mut moves = Vec::new();
    for (path, file) in paths.iter().zip(files) {
        let target = format!("{dir}/{path}");
        let tmp = format!("{}/.panel-upload-{}", parent(&target), laravel::str::random(12));
        let size = tokio::fs::metadata(file).await?.len();
        write += &format!("head -c {size} > {}\n", quote(&tmp));
        moves.push((tmp, target));
    }
    let temps: Vec<String> = moves.iter().map(|(tmp, _)| quote(tmp)).collect();
    let remove = format!("rm -f -- {}", temps.join(" "));
    if let Err(error) = ssh
        .feed(
            host,
            &format!("bash -c {}", quote(&write)),
            Source::Files(files.to_vec()),
        )
        .await
    {
        // nothing half-uploaded stays behind
        let _ = ssh.run(host, &remove, 30).await;
        return Err(error);
    }

    // rename into place; a name taken meanwhile keeps the existing file
    let script = set_args(moves.iter().flat_map(|(tmp, target)| [tmp, target]))
        + include_str!("../../scripts/remote/upload_commit.sh");
    Ok(output(&ssh.run(host, &script, 30).await?))
}

/// Every file and folder under `path` (default: the stack folder) in one listing, for the editor sidebar. node_modules,
/// vendor, .git, venvs (and /proc, /sys, /dev, /run) come back unlisted (lazy = 1). Over 20 000 entries only two levels
/// are sent, deeper folders lazy.
pub async fn tree(ssh: &Ssh, host: &str, input: &TreePath) -> laravel::Result<Value> {
    let path = input.path.clone().unwrap_or_default();
    // no path = the scope folder (stack folder, or $HOME when it is not accessible); root hosts start at the stack folder
    let script = format!(
        "{}P={}\n[ -n \"$P\" ] || P=${{R:-{}}}\n{}",
        scope(host)?,
        quote(&path),
        quote(&stack_dir(&ssh_config::host(host)?)),
        include_str!("../../scripts/remote/tree.sh")
    );
    let s = sections(&ssh.run(host, &script, 60).await?.output);
    if let Some(error) = s.get("error") {
        return Err(laravel::abort_with(422, error.clone()));
    }
    let partial = s.contains_key("partial");
    let rows: Vec<Value> = s
        .get("entries")
        .map(String::as_str)
        .unwrap_or("")
        .split('\n')
        .filter_map(|line| {
            let [kind, size, name, depth] = line.split('\t').collect::<Vec<_>>()[..] else {
                return None;
            };
            if name.is_empty() {
                return None;
            }
            // lazy: pruned, or (partial listing) a folder on the last level sent
            let lazy = depth == "P" || (partial && kind == "d" && depth == "2");
            let kind = match kind {
                "d" => "dir",
                "l" => "link",
                _ => "file",
            };
            Some(json!([kind, size.parse::<i64>().unwrap_or(0), name, u8::from(lazy)]))
        })
        .collect();
    Ok(json!({ "root": s.get("root").cloned().unwrap_or(path), "partial": partial, "entries": rows }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_ranges() {
        assert_eq!(range(Some("bytes=0-"), 10), Some(Ok((0, 9))));
        assert_eq!(range(Some("bytes=-3"), 10), Some(Ok((7, 9))));
        assert_eq!(range(Some("bytes=2-99"), 10), Some(Ok((2, 9))));
        assert_eq!(range(Some("bytes=10-"), 10), Some(Err(())));
        assert_eq!(range(None, 10), None);
    }
}
