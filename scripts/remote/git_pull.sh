cd "$D" || exit 1
[ -d "$F/.git" ] || { echo "bukan repo git: $F"; exit 1; }
command -v git >/dev/null || { echo "git belum terpasang di server"; exit 1; }
g() { git -c safe.directory='*' -C "$F" "$@"; }
mkdir -p .panel/deployed
old=$(g rev-parse HEAD) || exit 1
[ -f ".panel/deployed/$F" ] || echo "$old" > ".panel/deployed/$F"
# https://github.com/... without a token would ask for a username: pull over SSH with the server's key
# (registered on GitHub) instead, for this command only; .git/config stays as it is
via=()
url=$(g remote get-url origin 2>/dev/null)
case "$url" in https://github.com/*) via=(-c 'url.git@github.com:.insteadOf=https://github.com/'); echo "remote HTTPS -> pull lewat SSH (git@github.com) dengan key server";; esac
g "${via[@]}" pull --ff-only 2>&1; rc=$?
new=$(g rev-parse HEAD)
if [ $rc != 0 ]; then
  echo; echo "pull GAGAL (exit $rc), tidak ada yang berubah."
  case "$url" in *github.com*) github_hint;; esac
elif [ "$old" = "$new" ]; then echo "(tidak ada commit baru)"
else echo; echo "$(g rev-list --count "$old..$new") commit baru:"; g log --format='  %h %s' "$old..$new" | head -20; g diff --stat "$old" "$new" | tail -n 20; fi
exit $rc
