# File operations for the panel's code editor over ONE ssh connection (sent by terminal-server.mjs as the script of
# `ssh <host> bash -s -- <scope>`), so each operation costs a round trip instead of a new SSH login.
#
#   request : <id> <op> <arg1> <arg2> <arg3>        every arg base64, "-" for an empty one
#   reply   : <id> ok|err|conflict <field>...       every field base64
#   ops     : tree <dir>                  -> real dir, partial (0/1), rows "type<TAB>size<TAB>relpath<TAB>depth|P"
#             read <file>                 -> real path, sha1, content
#             write <file> <sha1> <text>  -> sha1                (conflict when the file changed since <sha1>)
#             move <path> <todir>         -> new path
#             put <dir> <name> <bytes>    -> new path            (never overwrites)
#
# Every path must resolve inside $1 (empty = the whole server; "/" itself is never moved). Editable files: regular, <= 2 MB.
# Same rules as FileController (editablePath, move, tree), which stays as the fallback.
panel_fs() {
  local R="$1" id op a b c p F D T n out
  R=${R:+$(realpath -m -- "$R")}; [ "$R" != / ] || R=
  arg() { [ "$1" = - ] || printf '%s' "$1" | base64 -d; }   # "-" = empty (an empty field would shift `read`)
  say() { local f; printf '%s %s' "$1" "$2"; shift 2; for f; do printf ' %s' "$(printf '%s' "$f" | base64 -w0)"; done; printf '\n'; }
  file() {   # $1 -> F = real path of an editable file, else reply + return 1
    F=$(realpath -e -- "$1" 2>/dev/null) || { say "$id" err "Tidak ada: $1"; return 1; }
    case "$F" in "$R"/?*) ;; *) say "$id" err "Di luar folder stack — pakai Terminal"; return 1;; esac
    [ -f "$F" ] || { say "$id" err "Bukan file biasa"; return 1; }
    [ "$(stat -c %s -- "$F")" -le 2097152 ] || { say "$id" err "File lebih dari 2 MB, edit lewat Terminal"; return 1; }
  }
  folder() {   # $1 -> D = real folder inside the scope ("" for /), else reply + return 1
    D=$(realpath -e -- "$1" 2>/dev/null) && [ -d "$D" ] || { say "$id" err "Bukan folder: $1"; return 1; }
    case "$D/" in "$R"/*) ;; *) say "$id" err "Di luar folder stack"; return 1;; esac
    [ "$D" != / ] || D=
  }
  item() {   # $1 -> F = parent resolved + name (a symlink stays a link), never "/" itself
    local base; base=$(basename -- "$1"); case "$base" in ""|.|..|*/*) say "$id" err "Nama tidak valid"; return 1;; esac
    F=$(realpath -e -- "$(dirname -- "$1")" 2>/dev/null) || { say "$id" err "Tidak ada: $1"; return 1; }
    [ "$F" != / ] || F=; F="$F/$base"
    case "$F" in "$R"/?*) ;; *) say "$id" err "Di luar folder stack — pakai Terminal"; return 1;; esac
    [ -e "$F" ] || [ -L "$F" ] || { say "$id" err "Tidak ada: $F"; return 1; }
  }
  rows() {   # like FileController::tree: heavy folders pruned (P), over 20 000 entries only two levels
    local all
    skip() { find . -mindepth 1 "$@" \( -name node_modules -o -name vendor -o -name .git -o -name __pycache__ -o -name .venv -o -name venv \
      -o -path ./proc -o -path ./sys -o -path ./dev -o -path ./run \) -prune -printf '%y\t%s\t%P\tP\n' -o -printf '%y\t%s\t%P\t%d\n' 2>/dev/null; }
    all=$(skip | head -n 20001)
    if [ "$(printf '%s\n' "$all" | wc -l)" -le 20000 ]; then echo 0; printf '%s\n' "$all"; else echo 1; skip -maxdepth 2 | head -n 20000; fi
  }

  while IFS=' ' read -r id op a b c; do
    case "$op" in
      tree)
        folder "$(arg "$a")" || continue
        out=$(cd -- "${D:-/}" && rows)
        say "$id" ok "${D:-/}" "${out:0:1}" "${out:2}" ;;   # out = "0|1" + newline + rows (rows may be empty)
      read)
        file "$(arg "$a")" || continue
        printf '%s ok %s %s %s\n' "$id" "$(printf '%s' "$F" | base64 -w0)" "$(sha1sum < "$F" | cut -c1-40 | tr -d '\n' | base64 -w0)" "$(base64 -w0 < "$F")" ;;
      write)
        file "$(arg "$a")" || continue
        if [ "$(sha1sum < "$F" | cut -c1-40)" != "$(arg "$b")" ]; then
          say "$id" conflict "File sudah berubah di server sejak dibuka. Muat ulang dulu (perubahan Anda tetap di editor)."; continue
        fi
        # temp file + rename: a dropped connection never leaves half a file; permissions kept; no .bak next to it
        T="$F.panel-$$$RANDOM"
        if arg "$c" > "$T" && chmod --reference="$F" -- "$T" && mv -f -- "$T" "$F"; then say "$id" ok "$(sha1sum < "$F" | cut -c1-40)"
        else rm -f -- "$T"; say "$id" err "Gagal menyimpan $F"; fi ;;
      move)
        item "$(arg "$a")" || continue
        folder "$(arg "$b")" || continue
        n=$(basename -- "$F")
        case "$D/" in "$F"/*) say "$id" err "Tidak bisa memindah folder ke dalam dirinya sendiri"; continue;; esac
        if [ -e "$D/$n" ] || [ -L "$D/$n" ]; then say "$id" err "Sudah ada: $D/$n"; continue; fi
        mv -n -- "$F" "${D:-/}/" && say "$id" ok "$D/$n" || say "$id" err "Gagal memindah $F" ;;
      put)
        folder "$(arg "$a")" || continue
        n=$(arg "$b"); case "$n" in ""|.|..|*/*) say "$id" err "Nama tidak valid: $n"; continue;; esac
        if [ -e "$D/$n" ] || [ -L "$D/$n" ]; then say "$id" err "Sudah ada: $D/$n"; continue; fi
        arg "$c" > "$D/$n" && say "$id" ok "$D/$n" || { rm -f -- "$D/$n"; say "$id" err "Gagal mengunggah $n"; } ;;
      *) say "$id" err "Operasi tidak dikenal: $op" ;;
    esac
  done
}
panel_fs "$1"
