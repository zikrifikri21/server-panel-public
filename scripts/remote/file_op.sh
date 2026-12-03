# item inside R: its parent resolved (symlinks too), the item itself not (a symlink is renamed/deleted as a link)
inside() {
  # "/" (any spelling: //, /., ...) never: its basename is "/" or holds one
  local b p; b=$(basename -- "$1"); case "$b" in ""|.|..|*/*) return 1;; esac
  p=$(realpath -e -- "$(dirname -- "$1")" 2>/dev/null) || return 1; [ "$p" != / ] || p=
  case "$p/$b" in "$R"/?*) printf '%s' "$p/$b";; *) return 1;; esac
}
case "$A" in
  file|folder)
    D=$(realpath -e -- "$1" 2>/dev/null) && [ -d "$D" ] || { echo "bukan folder: $1"; exit 1; }
    case "$D/" in "$R"/*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
    T="$D/$N"; [ -e "$T" ] || [ -L "$T" ] && { echo "sudah ada: $T"; exit 1; }
    if [ "$A" = file ]; then : > "$T"; else mkdir -- "$T"; fi && echo "dibuat: $T" ;;
  rename)
    F=$(inside "$1") || { echo "di luar $R — pakai Terminal"; exit 1; }
    [ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; exit 1; }
    T="$(dirname -- "$F")/$N"; [ -e "$T" ] || [ -L "$T" ] && { echo "sudah ada: $T"; exit 1; }
    mv -n -- "$F" "$T" && echo "di-rename: $F -> $T" ;;
  delete)
    fail=0
    for x in "$@"; do
      F=$(inside "$x") || { echo "dilewati (di luar $R): $x"; fail=1; continue; }
      [ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; continue; }
      rm -rf -- "$F" && echo "dihapus: $F" || fail=1
    done
    exit $fail ;;
  chmod|chown)
    fail=0
    for x in "$@"; do
      F=$(inside "$x") || { echo "dilewati (di luar $R): $x"; fail=1; continue; }
      [ -L "$F" ] && { echo "dilewati (symlink): $F"; continue; }
      [ -e "$F" ] || { echo "tidak ada: $F"; continue; }
      $A $REC -- "$N" "$F" && echo "$A $N: $F" || fail=1
    done
    exit $fail ;;
  extract)
    F=$(inside "$1") && [ -f "$F" ] || { echo "bukan file di dalam $R: $1"; exit 1; }
    case "$F" in
      *.zip) T=${F%.zip};; *.tar.gz) T=${F%.tar.gz};; *.tgz) T=${F%.tgz};; *.tar) T=${F%.tar};;
      *) echo "bukan arsip (.zip, .tar.gz, .tgz, .tar): $F"; exit 1;;
    esac
    [ -e "$T" ] || [ -L "$T" ] && { echo "folder tujuan sudah ada: $T"; exit 1; }
    mkdir -- "$T" || exit 1
    case "$F" in
      *.zip) unzip -q -- "$F" -d "$T" 2>/dev/null \
               || python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$F" "$T" \
               || { rm -rf -- "$T"; echo "gagal ekstrak (unzip / python3 tidak ada?)"; exit 1; } ;;
      *.tar) tar -xf "$F" -C "$T" || { rm -rf -- "$T"; exit 1; } ;;
      *) tar -xzf "$F" -C "$T" || { rm -rf -- "$T"; exit 1; } ;;
    esac
    # ponytail: zip-slip is left to unzip/python/tar (all refuse ../ members); symlinks are checked here
    find "$T" -type l | while IFS= read -r l; do
      case "$(realpath -m -- "$l")/" in "$R"/*) ;; *) rm -f -- "$l"; echo "symlink ke luar $R dihapus: $l";; esac
    done
    only=$(ls -A -- "$T")
    if [ "$(ls -A -- "$T" | wc -l)" = 1 ] && [ -d "$T/$only" ]; then
      mv -- "$T/$only" "$T/.panel-inner" && find "$T/.panel-inner" -mindepth 1 -maxdepth 1 -exec mv -t "$T" {} + && rmdir -- "$T/.panel-inner"
    fi
    echo "diekstrak ke $T: $(find "$T" -type f | wc -l) file" ;;
esac
