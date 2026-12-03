D=$1 S=$2 A=$3 B=$4 N=$5 P=$6 K=$7 L=$8
cd "$D" || exit 1
g() { git -c safe.directory='*' -C "$A" "$@"; }
[ "$(g rev-parse --abbrev-ref HEAD)" = "$B" ] || { echo "dilewati: $A sedang di branch $(g rev-parse --abbrev-ref HEAD), push ke $B"; exit 0; }
old=$(g rev-parse HEAD)
via=()
case "$(g remote get-url origin 2>/dev/null)" in https://github.com/*) via=(-c 'url.git@github.com:.insteadOf=https://github.com/');; esac
g "${via[@]}" pull --ff-only 2>&1 || { echo "pull GAGAL"; github_hint; alert "auto-deploy $A: git pull GAGAL di $(hostname)"; exit 1; }
[ "$old" = "$(g rev-parse HEAD)" ] && { echo "tidak ada commit baru"; exit 0; }
"$S" deploy "$A" 2>&1 || { echo "deploy GAGAL"; alert "auto-deploy $A GAGAL di $(hostname) (commit $(g rev-parse --short HEAD)); log: .panel/logs/$L"; exit 1; }
record_deploy "$A" "$L"
echo "selesai: $(g log -1 --format='%h %s')"
