record_deploy() {
  local c
  [ -d "$D/$1/.git" ] || return 0
  c=$(git -c safe.directory='*' -C "$D/$1" rev-parse HEAD 2>/dev/null) || return 0
  mkdir -p "$D/.panel/deployed" "$D/.panel/history"
  echo "$c" > "$D/.panel/deployed/$1"
  echo "$(date +%s) $c ${2:--}" >> "$D/.panel/history/$1"
}
