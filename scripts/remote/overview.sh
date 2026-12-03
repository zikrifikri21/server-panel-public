echo @@uptime; uptime -p
echo @@load; cut -d' ' -f1-3 /proc/loadavg
echo @@cpus; nproc
echo @@mem; free -b | awk '/^Mem:/{print $2, $7}'
echo @@disk; df -B1 --output=size,avail / | tail -1
echo @@stacksh; [ -f "$S" ] && { kit_sha; echo "$S"; }
# folders in the stack folder whose git remote is on GitHub (read from .git/config: git need not be installed)
echo @@github
for g in "$D"/*/.git/config; do
  [ -f "$g" ] || continue
  u=$(sed -n 's/^[[:space:]]*url[[:space:]]*=[[:space:]]*//p' "$g" | grep -m1 'github\.com')
  [ -n "$u" ] && { d=${g%/.git/config}; printf '%s\t%s\n' "${d##*/}" "$u"; }
done
# pulled but not deployed yet: .panel/deployed/<folder> holds the commit of the last deploy (see deploy, gitPull)
echo @@pending
if command -v git >/dev/null; then
  for M in "$D"/.panel/deployed/*; do
    [ -f "$M" ] || continue
    n=${M##*/}; old=$(cat "$M"); new=$(git -c safe.directory='*' -C "$D/$n" rev-parse HEAD 2>/dev/null) || continue
    [ "$old" != "$new" ] || continue
    printf '%s\t%s\t%s\t%s\n' "$n" "$(git -c safe.directory='*' -C "$D/$n" rev-list --count "$old..$new" 2>/dev/null)" \
      "$(git -c safe.directory='*' -C "$D/$n" diff --shortstat "$old" "$new" 2>/dev/null | sed 's/^ *//')" \
      "$(git -c safe.directory='*' -C "$D/$n" log --format=%s -5 "$old..$new" 2>/dev/null | tr '\t\n' ' \037')"
  done
fi
if [ -f "$D/stack.conf" ]; then
  cd "$D"
  echo @@dir; pwd
  echo @@apps; cat apps.list
  echo @@ps; docker compose ps -a --format json 2>/dev/null
  # database moved by `stack.sh dbmigrate`, app not deployed since: docker/dbmigrated/<app> = "<from> <to>"
  echo @@dbpending
  for M in docker/dbmigrated/*; do [ -f "$M" ] && printf '%s %s\n' "${M##*/}" "$(cat "$M")"; done
fi
